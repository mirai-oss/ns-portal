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
// 社長・本部・マスター = 全店と設定 ／ 店長 = 自分の所属店だけ ／ それ以外 = 使えない
export type Caller = { id: string; admin: boolean; storeIds: string[] };
export async function gbpCaller(req: Request, sb: Sb): Promise<Caller> {
  const uid = await verifiedUid(req, sb);
  if (!uid) throw new GbpError(401, "ログインが必要です");
  return await callerOf(sb, uid);
}
export async function callerOf(sb: Sb, uid: string): Promise<Caller> {
  const { data: u } = await sb.from("users").select("id,role,is_active,is_master").eq("id", uid).maybeSingle();
  if (!u || !u.is_active) throw new GbpError(403, "この機能は使えません");
  const admin = !!u.is_master || u.role === "CEO" || u.role === "HQ";
  if (!admin && u.role !== "TENCHO") throw new GbpError(403, "この機能は、社長・本部・店長だけが使えます");
  let storeIds: string[] = [];
  if (!admin) {
    const { data } = await sb.from("user_stores").select("store_id").eq("user_id", uid);
    storeIds = (data ?? []).map((x: { store_id: string }) => x.store_id);
  }
  return { id: u.id, admin, storeIds };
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
