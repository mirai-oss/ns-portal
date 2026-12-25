// 集客（Googleビジネスプロフィール連携）の共通部品（2026-12-23）
// 方針: トークン・秘密は戻り値にもログにも出さない。権限の判定はすべてサーバー側（ここ）で行う。
import { randomB64Url, sha256B64Url, sha256Hex, svc } from "./google-calendar.ts";
import { verifiedUid } from "./auth-verify.ts";
export { corsHeaders, jsonRes, revokeToken, svc, sha256Hex } from "./google-calendar.ts";

export type Sb = ReturnType<typeof svc>;
export const GBP_SCOPE = "https://www.googleapis.com/auth/business.manage";
export const GBP_SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email", GBP_SCOPE];
export const GBP_REDIRECT = "https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/gbp-oauth-callback";
export const GBP_PAGE = "https://mirai-oss.github.io/ns-portal/shukyaku.html"; // 戻り先は固定（リクエストから受け取らない）

export class GbpError extends Error {
  constructor(public status: number, msg: string, public code = "") { super(msg); }
}

// ---- だれが・どのお店を ----
// マスター = 全法人 ／ 社長・本部 = 自分が所属する法人（今日有効）の店と設定 ／ 店長 = 自分の所属店だけ ／ それ以外 = 使えない
// マスター以外は、法人（corpIds）が空なら何も見えない。
export type Caller = { id: string; admin: boolean; master: boolean; storeIds: string[]; corpIds: string[]; lead?: boolean };
// team = チーム長も使える画面（現場の画面だけ）。ほかは今までどおり、社長・本部・店長だけ
export async function gbpCaller(req: Request, sb: Sb, team = false): Promise<Caller> {
  const uid = await verifiedUid(req, sb);
  if (!uid) throw new GbpError(401, "ログインが必要です");
  return await callerOf(sb, uid, team);
}
// deno-lint-ignore no-explicit-any
function rows(r: { data: any; error: { code?: string } | null }): any[] {
  if (r.error) { console.error("gbp scope", r.error.code); throw new GbpError(500, "権限を確認できませんでした。少し待ってやり直してください"); }
  return r.data ?? [];
}
// 「今日」は DB の current_date と同じ（UTC）
const today = () => new Date().toISOString().slice(0, 10);
export type StoreCorp = { id: string; name: string; corporationId: string | null; active: boolean; sortOrder: number; type?: string | null };
// 全店と、今日の法人（DB の store_corp_today と同じ決め方: 今日を含む期間のうち開始が新しいもの → 無ければ stores.corporation_id）
export async function storesWithCorp(sb: Sb): Promise<StoreCorp[]> {
  const d = today();
  const [st, pr] = await Promise.all([
    sb.from("stores").select("id,name,is_active,sort_order,corporation_id,location_type").order("sort_order"),
    sb.from("store_corporation_periods").select("store_id,corporation_id,valid_from,valid_to").lte("valid_from", d).or(`valid_to.is.null,valid_to.gte.${d}`).order("valid_from", { ascending: false }),
  ]);
  const now = new Map<string, string>();
  for (const p of rows(pr)) if (!now.has(p.store_id)) now.set(p.store_id, p.corporation_id);
  return rows(st).map((s) => ({ id: s.id, name: s.name, corporationId: now.get(s.id) ?? s.corporation_id ?? null, active: s.is_active, sortOrder: s.sort_order, type: s.location_type }));
}
// 過去の月の記録（広告費・予約の効果・口コミURLの記録）は、PL の鍵と同じ決め方で見せる:
// その月の 1 日の時点の会社が自分の会社か、自分の担当の店（所属・チーム）。マスターは全部。
export async function monthGate(sb: Sb, c: Caller): Promise<(storeId: string, ym: string) => boolean> {
  if (c.master) return () => true;
  const [st, pr, us, me] = await Promise.all([
    sb.from("stores").select("id,corporation_id"),
    sb.from("store_corporation_periods").select("store_id,corporation_id,valid_from,valid_to").order("valid_from", { ascending: false }),
    sb.from("user_stores").select("store_id").eq("user_id", c.id),
    sb.from("users").select("team_id").eq("id", c.id).maybeSingle(),
  ]);
  const teamId = (me.data as { team_id?: string } | null)?.team_id;
  const team = teamId ? rows(await sb.from("team_stores").select("store_id").eq("team_id", teamId)) : [];
  const assigned = new Set([...rows(us), ...team].map((x) => x.store_id as string));
  const base = new Map(rows(st).map((s) => [s.id as string, s.corporation_id as string | null]));
  const periods = rows(pr);
  return (storeId, ym) => {
    if (assigned.has(storeId)) return true;
    const day = ym + "-01";
    const p = periods.find((x) => x.store_id === storeId && x.valid_from <= day && (!x.valid_to || x.valid_to >= day));
    const corp = (p?.corporation_id ?? base.get(storeId)) as string | null | undefined;
    return !!corp && c.corpIds.includes(corp);
  };
}

export async function callerOf(sb: Sb, uid: string, team = false): Promise<Caller> {
  const { data: u } = await sb.from("users").select("id,role,is_active,is_master,team_id").eq("id", uid).maybeSingle();
  if (!u || !u.is_active) throw new GbpError(403, "この機能は使えません");
  const master = !!u.is_master;
  const admin = master || u.role === "CEO" || u.role === "HQ";
  const isTeam = team && u.role === "TEAM";
  if (!admin && !isTeam && u.role !== "TENCHO") throw new GbpError(403, `この機能は、社長・本部・${team ? "チーム長・" : ""}店長だけが使えます`);
  const stores = await storesWithCorp(sb);
  let storeIds: string[], corpIds: string[];
  if (master) {
    storeIds = stores.map((s) => s.id);
    corpIds = rows(await sb.from("corporations").select("id")).map((c) => c.id);
  } else if (admin) {
    const d = today();
    const uc = rows(await sb.from("user_corporations").select("corporation_id").eq("user_id", uid).lte("valid_from", d).or(`valid_to.is.null,valid_to.gte.${d}`));
    corpIds = [...new Set(uc.map((x) => x.corporation_id as string))];
    storeIds = stores.filter((s) => s.corporationId && corpIds.includes(s.corporationId)).map((s) => s.id);
  } else {
    storeIds = rows(await sb.from("user_stores").select("store_id").eq("user_id", uid)).map((x) => x.store_id);
    if (isTeam && u.team_id) storeIds = [...new Set([...storeIds, ...rows(await sb.from("team_stores").select("store_id").eq("team_id", u.team_id)).map((x) => x.store_id)])];
    // 会社のお店を全部見られるチーム長（現場の画面だけの印。担当店の表は、承認やお知らせの宛先にも使うので増やさない）
    if (isTeam) {
      const wide = rows(await sb.from("flr_viewers").select("corporation_id").eq("user_id", uid)).map((x) => x.corporation_id);
      storeIds = [...new Set([...storeIds, ...stores.filter((s) => s.type === "store" && s.corporationId && wide.includes(s.corporationId)).map((s) => s.id)])];
    }
    corpIds = [...new Set(stores.filter((s) => storeIds.includes(s.id) && s.corporationId).map((s) => s.corporationId!))];
  }
  return { id: u.id, admin, master, storeIds, corpIds, lead: admin || isTeam };
}

// ---- トークンの暗号化（AES-256-GCM。鍵は GBP_TOKEN_KEY）----
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function key(): Promise<CryptoKey> {
  const bytes = unb64((Deno.env.get("GBP_TOKEN_KEY") ?? "").trim());
  if (bytes.length !== 32) throw new GbpError(500, "サーバーの設定（暗号化の鍵）が未完了です", "not_ready");
  return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptGbp(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(), new TextEncoder().encode(plain)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
export async function decryptGbp(cipher: string): Promise<string> {
  const all = unb64(cipher);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await key(), all.slice(12)));
}

// 同じ Google アカウントを、会社ごとに 1 回ずつつなげる。Google 側の取り消しは、ほかの会社の接続のトークンまで止まることがあるので、
// そのアカウントの接続がほかに残っていないときだけにする（exceptId: いま切る接続）。
export async function sharedAccount(sb: Sb, accountSub: string, exceptId?: string): Promise<boolean> {
  let q = sb.from("gbp_connections").select("id").eq("provider", "google").eq("account_sub", accountSub).not("token_cipher", "is", null);
  if (exceptId) q = q.neq("id", exceptId);
  const { data, error } = await q;
  return !!error || (data ?? []).length > 0; // 読めないときは、取り消さない側にする
}

export function oauthReady(): boolean {
  return ["GBP_CLIENT_ID", "GBP_CLIENT_SECRET", "GBP_TOKEN_KEY"].every((k) => !!(Deno.env.get(k) ?? "").trim());
}
export async function startOauth(sb: Sb, userId: string, corporationId: string | null): Promise<string> {
  if (!oauthReady()) throw new GbpError(409, "Googleの許可（API申請）を待っています。許可が出たら、ここからつなげます。", "not_ready");
  await sb.from("gbp_oauth_states").delete().lt("expires_at", new Date().toISOString());
  const state = randomB64Url(32), verifier = randomB64Url(48);
  const { error } = await sb.from("gbp_oauth_states").insert({ state_hash: await sha256Hex(state), user_id: userId, code_verifier: verifier, corporation_id: corporationId });
  if (error) throw new GbpError(500, "開始できませんでした");
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: Deno.env.get("GBP_CLIENT_ID")!, redirect_uri: GBP_REDIRECT, response_type: "code", scope: GBP_SCOPES.join(" "),
    access_type: "offline", prompt: "consent select_account", include_granted_scopes: "false", state,
    code_challenge: await sha256B64Url(verifier), code_challenge_method: "S256",
  });
}

// ---- Googleとの通信 ----
export class Google {
  private tokens = new Map<string, string>();
  constructor(private sb: Sb) {}

  async token(connectionId: string): Promise<string> {
    const hit = this.tokens.get(connectionId);
    if (hit) return hit;
    const { data: c } = await this.sb.from("gbp_connections").select("id,token_cipher,status").eq("id", connectionId).maybeSingle();
    if (!c || c.status !== "active" || !c.token_cipher) throw new GbpError(409, "Googleアカウントとの接続が切れています。「サービス連携」からつなぎ直してください", "reconnect");
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", refresh_token: await decryptGbp(c.token_cipher),
        client_id: Deno.env.get("GBP_CLIENT_ID") ?? "", client_secret: Deno.env.get("GBP_CLIENT_SECRET") ?? "",
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      if (j?.error === "invalid_grant") {
        await this.sb.from("gbp_connections").update({ status: "invalid", last_error: "invalid_grant" }).eq("id", c.id);
        throw new GbpError(409, "Googleアカウントとの接続が切れています。「サービス連携」からつなぎ直してください", "reconnect");
      }
      throw new GbpError(502, "Googleに接続できませんでした。少し待ってやり直してください");
    }
    await this.sb.from("gbp_connections").update({ last_used_at: new Date().toISOString(), last_error: null }).eq("id", c.id);
    this.tokens.set(connectionId, j.access_token);
    return j.access_token;
  }

  // deno-lint-ignore no-explicit-any
  async call(connectionId: string, url: string, init: { method?: string; body?: unknown } = {}): Promise<any> {
    const t = await this.token(connectionId);
    const r = await fetch(url, {
      method: init.method ?? "GET",
      headers: { Authorization: "Bearer " + t, ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    // deno-lint-ignore no-explicit-any
    const e = (j as any)?.error ?? {};
    const detail = String(e.message ?? "").slice(0, 300);
    console.error("gbp google error", r.status, e.status ?? "", detail);
    if (r.status === 429 || (r.status === 403 && /quota|has not been used|disabled/i.test(detail))) {
      throw new GbpError(503, "GoogleのAPIがまだ使えません（許可待ち、または回数の上限です）。時間をおいてやり直してください", "quota");
    }
    if (r.status === 403) throw new GbpError(403, "このGoogleアカウントには、このお店を操作する権限がありません", "google_forbidden");
    if (r.status === 404) throw new GbpError(404, "Googleに見つかりませんでした（すでに消えている可能性があります）", "google_404");
    if (r.status >= 500) throw new GbpError(502, "Google側が一時的に不調です。少し待ってやり直してください");
    throw new GbpError(400, "Googleが受け付けませんでした: " + (detail || r.status));
  }
}
