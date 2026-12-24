// 集客のInstagramの操作の中身（2026-12-24）。index.ts から呼ぶ（テストできるように分けてある）。
// 権限: 店長は自分の店の看板の閲覧と投稿 ／ つなぐ・解除は社長・本部だけ。判定はすべてここ（サーバー）で行う。
// 二重投稿を防ぐのが最優先: 公開の命令（media_publish）を送って結果が分からないときは、自動では二度と送らない。
// deno-lint-ignore-file no-explicit-any
import { type Caller, decryptGbp, encryptGbp, GbpError, type Sb, sha256Hex } from "../_shared/gbp.ts";
import { randomB64Url } from "../_shared/google-calendar.ts";
import { IG_GRAPH, IG_REDIRECT, IG_SCOPES, IG_VER, IgError, igFetch, igReady, RECONNECT } from "../_shared/instagram.ts";

export const TIMING = { pollMs: 2000, maxMs: 25000 }; // 写真の準備を待つ間隔と上限（テストでは短くする）
const UNKNOWN = "公開できたか確認できませんでした。Instagramを見て、出ていなければやり直してください";
const POST_COLS = "id,group_id,brand_id,body,photo_url,status,scheduled_at,published_at,permalink,error,created_at";
const nowIso = () => new Date().toISOString();
const isUuid = (v: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v ?? ""));
const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("ig db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
// 監査には、トークン・本文を入れない
const audit = (sb: Sb, user: string | null, action: string, detail: Record<string, unknown> = {}) => sb.from("gbp_audit").insert({ user_id: user, action, detail });
const adminOnly = (c: Caller) => { if (!c.admin) throw new GbpError(403, "この設定は、社長・本部だけが変えられます"); };

async function brandsOf(sb: Sb, c: Caller): Promise<any[]> {
  if (!c.storeIds.length) return [];
  return ck(await sb.from("shukyaku_brands").select("id,store_id,name").in("store_id", c.storeIds)) as any[];
}
async function needBrand(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const x: any = isUuid(id) ? ck(await sb.from("shukyaku_brands").select("id,store_id,name").eq("id", id as string).maybeSingle()) : null;
  if (!x || !c.storeIds.includes(x.store_id)) throw new GbpError(403, "この看板は操作できません");
  return x;
}
async function needPost(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const p: any = isUuid(id) ? ck(await sb.from("ig_posts").select("*").eq("id", id as string).maybeSingle()) : null;
  if (!p) bad("投稿が見つかりません");
  await needBrand(sb, c, p.brand_id);
  return p;
}
const accountOf = async (sb: Sb, brandId: string): Promise<any> => ck(await sb.from("ig_accounts").select("*").eq("brand_id", brandId).maybeSingle());
const invalidate = (sb: Sb, id: string) => sb.from("ig_accounts").update({ status: "invalid", last_error: "token" }).eq("id", id);

// ---- 投稿の検査 ----
const mediaBase = () => `${(Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "")}/storage/v1/object/public/gbp-media/`;
export function okPhoto(url: string): boolean { // 自分のところの gbp-media の写真（JPEG）だけ
  const base = mediaBase();
  return url.startsWith(base) && /^\d{4}-\d{2}\/[0-9a-f-]{36}\.jpg$/.test(url.slice(base.length));
}
function postFields(b: any): { body: string; photo_url: string } {
  const body = String(b.body ?? "").trim(), photo_url = String(b.photoUrl ?? "");
  if (!body) bad("投稿の文章を入れてください");
  if (body.length > 2200) bad("文章は2,200字までです");
  if ((body.match(/[#＃][^\s#＃]+/g) ?? []).length > 30) bad("ハッシュタグは30個までです");
  if ((body.match(/@[A-Za-z0-9_.]+/g) ?? []).length > 20) bad("@（メンション）は20個までです");
  if (!photo_url) bad("写真を1枚選んでください");
  if (!okPhoto(photo_url)) bad("写真をもう一度選んでください");
  return { body, photo_url };
}

// ---- 公開 ----
type Result = { ok: boolean; pending?: boolean; error?: string };
async function fail(sb: Sb, id: string, error: string, extra: Record<string, unknown> = {}): Promise<Result> {
  await sb.from("ig_posts").update({ status: "failed", error, ...extra, updated_at: nowIso() }).eq("id", id).eq("status", "sending");
  return { ok: false, error };
}
async function published(sb: Sb, id: string, mediaId: string | null, token: string): Promise<Result> {
  // ここで保存に失敗しても「失敗」にしない（送信中のまま残り、tick が公開済みを確かめる）
  const r = await sb.from("ig_posts").update({ status: "published", published_at: nowIso(), media_id: mediaId, error: null, updated_at: nowIso() }).eq("id", id);
  if (r.error) console.error("ig db", r.error.code);
  if (mediaId) {
    try {
      const { json } = await igFetch(`${IG_GRAPH}/${IG_VER}/${mediaId}`, { fields: "permalink", access_token: token });
      if (json.permalink) await sb.from("ig_posts").update({ permalink: String(json.permalink) }).eq("id", id);
    } catch (_) { /* リンクが取れなくても、公開はできている */ }
  }
  return { ok: true };
}
const containerStatus = async (containerId: string, token: string): Promise<string> =>
  String((await igFetch(`${IG_GRAPH}/${IG_VER}/${containerId}`, { fields: "status_code", access_token: token })).json.status_code ?? "");

// 状態が「送信中」の投稿を、公開まで進める（呼ぶ前に、必ず1人だけが「送信中」を確保する）
async function advance(sb: Sb, p: any, a: any): Promise<Result> {
  const sent = !!p.publish_sent_at; // 前の回で公開の命令を送っている
  if (!a || a.status !== "active" || !a.token_cipher) return await fail(sb, p.id, sent ? UNKNOWN : RECONNECT);
  let token = "";
  try {
    token = await decryptGbp(a.token_cipher);
    let containerId: string = p.container_id ?? "";
    if (!containerId) {
      const { json } = await igFetch(`${IG_GRAPH}/${IG_VER}/${a.ig_user_id}/media`, { image_url: p.photo_url, caption: p.body, access_token: token }, "POST");
      containerId = String(json.id ?? "");
      if (!containerId) throw new IgError("unknown", "Instagramの返事を確認できませんでした。やり直してください");
      ck(await sb.from("ig_posts").update({ container_id: containerId, updated_at: nowIso() }).eq("id", p.id));
    }
    for (const t0 = Date.now();;) {
      const s = await containerStatus(containerId, token);
      if (s === "PUBLISHED") return await published(sb, p.id, p.media_id ?? null, token);
      if (sent) return await fail(sb, p.id, UNKNOWN);
      if (s === "FINISHED") break;
      if (s === "ERROR" || s === "EXPIRED") { // この入れ物は公開できないので、次は作り直す
        return await fail(sb, p.id, "Instagramが写真を受け付けませんでした。写真を確かめて、やり直してください", { container_id: null });
      }
      if (Date.now() - t0 >= TIMING.maxMs) return { ok: true, pending: true }; // 続きは tick
      await new Promise((r) => setTimeout(r, TIMING.pollMs));
    }
    // 公開の命令は、印を付けられた1回だけが送る
    const mine = ck(await sb.from("ig_posts").update({ publish_sent_at: nowIso(), updated_at: nowIso() }).eq("id", p.id).eq("status", "sending").is("publish_sent_at", null).select("id")) as any[];
    if (!mine.length) return { ok: true, pending: true };
    let mediaId = "";
    try {
      const { json } = await igFetch(`${IG_GRAPH}/${IG_VER}/${a.ig_user_id}/media_publish`, { creation_id: containerId, access_token: token }, "POST");
      mediaId = String(json.id ?? "");
      if (!mediaId) throw new IgError("unknown", UNKNOWN);
    } catch (e) { // 送り直さない。公開されたかだけを確かめる
      if (await containerStatus(containerId, token).catch(() => "") === "PUBLISHED") return await published(sb, p.id, null, token);
      const kind = e instanceof IgError ? e.kind : "unknown";
      if (kind === "auth") await invalidate(sb, a.id);
      return await fail(sb, p.id, kind === "unknown" ? UNKNOWN : (e as Error).message);
    }
    return await published(sb, p.id, mediaId, token);
  } catch (e) {
    if (e instanceof IgError && e.kind === "auth") await invalidate(sb, a.id);
    return await fail(sb, p.id, sent ? UNKNOWN : e instanceof GbpError ? e.message : "公開できませんでした。少し待ってやり直してください");
  }
}
// 取り合い防止: 状態を「送信中」に変えられた1回だけが進める。人の操作でのやり直しは、入れ物は使い回し、送った印だけ消す
async function publishPost(sb: Sb, p: any, from: string[]): Promise<Result> {
  const got = ck(await sb.from("ig_posts").update({ status: "sending", error: null, publish_sent_at: null, updated_at: nowIso() }).eq("id", p.id).in("status", from).select("*")) as any[];
  if (!got.length) return { ok: false, error: "すでに処理中です" };
  return await advance(sb, got[0], await accountOf(sb, got[0].brand_id));
}

// ---- 定期の仕事（10分ごと）: 止まった投稿の続き → 予約投稿 → トークンの更新 → 数字 ----
export function needsRefresh(a: any, now = Date.now()): boolean { // 24時間以上たっていて、期限前で、期限まで10日以内
  const exp = Date.parse(a.token_expires_at ?? ""), last = Date.parse(a.token_refreshed_at ?? a.connected_at ?? "");
  return a.status === "active" && exp > now && exp - now <= 10 * 864e5 && now - last >= 864e5;
}
async function care(sb: Sb, a: any, res: { refreshed: number; stats: number; errors: number }): Promise<void> {
  const exp = Date.parse(a.token_expires_at ?? "");
  if (exp <= Date.now()) { await invalidate(sb, a.id); return; }
  try {
    let token = await decryptGbp(a.token_cipher);
    if (needsRefresh(a)) {
      const { json } = await igFetch(`${IG_GRAPH}/refresh_access_token`, { grant_type: "ig_refresh_token", access_token: token });
      if (json.access_token) {
        token = String(json.access_token);
        ck(await sb.from("ig_accounts").update({ token_cipher: await encryptGbp(token), token_refreshed_at: nowIso(),
          token_expires_at: new Date(Date.now() + Number(json.expires_in ?? 5184000) * 1000).toISOString(), last_error: null }).eq("id", a.id).eq("status", "active"));
        res.refreshed++;
      }
    }
    if (!a.stats_at || Date.now() - Date.parse(a.stats_at) > 20 * 3600e3) {
      const { json } = await igFetch(`${IG_GRAPH}/${IG_VER}/me`, { fields: "user_id,username,name,account_type,followers_count,media_count", access_token: token });
      const me = json.data?.[0] ?? json;
      ck(await sb.from("ig_accounts").update({ username: me.username ?? a.username, name: me.name ?? a.name, followers_count: me.followers_count ?? null, media_count: me.media_count ?? null, stats_at: nowIso() }).eq("id", a.id));
      res.stats++;
    }
  } catch (e) {
    res.errors++;
    if (e instanceof IgError && e.kind === "auth") await invalidate(sb, a.id);
  }
}
export async function tick(sb: Sb): Promise<any> {
  const t0 = Date.now(), left = () => 100_000 - (Date.now() - t0);
  const res = { posts: 0, resumed: 0, refreshed: 0, stats: 0, errors: 0 };
  const old = new Date(Date.now() - 10 * 60e3).toISOString();
  const stuck = ck(await sb.from("ig_posts").select("id").eq("status", "sending").lt("updated_at", old).order("updated_at").limit(20)) as any[];
  for (const s of stuck) {
    if (left() < 40_000) break;
    const got = ck(await sb.from("ig_posts").update({ updated_at: nowIso() }).eq("id", s.id).eq("status", "sending").lt("updated_at", old).select("*")) as any[];
    if (!got.length) continue;
    const p = got[0];
    // 入れ物を作る前に止まったものは、何も送っていない
    const r = p.container_id ? await advance(sb, p, await accountOf(sb, p.brand_id)) : await fail(sb, p.id, "送信の途中で止まりました。もう一度やり直してください");
    r.ok ? res.resumed++ : res.errors++;
  }
  const due = ck(await sb.from("ig_posts").select("*").eq("status", "scheduled").lte("scheduled_at", nowIso()).order("scheduled_at").limit(20)) as any[];
  for (const p of due) {
    if (left() < 40_000) break;
    (await publishPost(sb, p, ["scheduled"])).ok ? res.posts++ : res.errors++;
  }
  const accounts = ck(await sb.from("ig_accounts").select("*").eq("status", "active")) as any[];
  for (const a of accounts) {
    if (left() < 30_000) break;
    await care(sb, a, res);
  }
  return res;
}

// ---- 画面からの操作 ----
export async function handle(sb: Sb, c: Caller, b: any): Promise<any> {
  switch (b.action) {
    case "ig_status": {
      const ids = (await brandsOf(sb, c)).map((x) => x.id);
      const rows = ids.length ? ck(await sb.from("ig_accounts").select("brand_id,username,name,status,followers_count,media_count,token_expires_at").in("brand_id", ids)) as any[] : [];
      return { ready: igReady(), brands: rows.map((a) => ({ brandId: a.brand_id, username: a.username, name: a.name, status: a.status, followersCount: a.followers_count, mediaCount: a.media_count, tokenExpiresAt: a.token_expires_at })) };
    }
    case "ig_connect_start": {
      adminOnly(c); const br = await needBrand(sb, c, b.brandId);
      if (!igReady()) throw new GbpError(409, "Instagramの設定が終わっていません（準備中）", "not_ready");
      await sb.from("ig_oauth_states").delete().lt("expires_at", nowIso());
      const state = randomB64Url(32);
      ck(await sb.from("ig_oauth_states").insert({ state_hash: await sha256Hex(state), user_id: c.id, brand_id: br.id, expires_at: new Date(Date.now() + 10 * 60e3).toISOString() }));
      return { url: "https://www.instagram.com/oauth/authorize?" + new URLSearchParams({ client_id: Deno.env.get("IG_APP_ID")!.trim(), redirect_uri: IG_REDIRECT, response_type: "code", scope: IG_SCOPES.join(","), state, force_reauth: "true" }) };
    }
    case "ig_disconnect": {
      adminOnly(c); const br = await needBrand(sb, c, b.brandId);
      ck(await sb.from("ig_accounts").update({ token_cipher: null, status: "disconnected" }).eq("brand_id", br.id));
      await audit(sb, c.id, "ig_disconnect", { brand_id: br.id });
      return { ok: true };
    }
    case "ig_posts": {
      const tab = ["published", "scheduled", "draft", "failed"].includes(b.tab) ? b.tab : "published";
      const ids = (await brandsOf(sb, c)).map((x) => x.id);
      if (!ids.length) return { rows: [] };
      // 送信中のものは「公開済み」のタブに「送信中」として出す
      return { rows: ck(await sb.from("ig_posts").select(POST_COLS).in("brand_id", ids).in("status", tab === "published" ? ["published", "sending"] : [tab]).order("created_at", { ascending: false }).limit(100)) };
    }
    case "ig_save": { // mode: draft / schedule / now
      const mode = ["draft", "schedule", "now"].includes(b.mode) ? b.mode : bad("操作が正しくありません");
      const f = postFields(b), brandIds = [...new Set((Array.isArray(b.brandIds) ? b.brandIds : []).map(String))];
      if (!brandIds.length) bad("アカウントを選んでください");
      for (const id of brandIds) {
        const br = await needBrand(sb, c, id), a = await accountOf(sb, br.id);
        if (!a || a.status !== "active") bad(`${br.name}はInstagramがつながっていません`);
      }
      let scheduled_at: string | null = null;
      if (mode === "schedule") {
        const t = Date.parse(String(b.scheduledAt ?? ""));
        if (!(t > Date.now())) bad("予約の日時は、今より後を選んでください");
        if (t > Date.now() + 60 * 864e5) bad("予約は60日先までです");
        scheduled_at = new Date(t).toISOString();
      }
      const group_id = crypto.randomUUID();
      const rows = ck(await sb.from("ig_posts").insert(brandIds.map((brand_id) => ({ ...f, group_id, brand_id, status: mode === "schedule" ? "scheduled" : "draft", scheduled_at, created_by: c.id }))).select("*")) as any[];
      for (const p of rows) await audit(sb, c.id, "ig_" + (mode === "schedule" ? "schedule" : mode === "now" ? "publish" : "draft"), { post_id: p.id, brand_id: p.brand_id });
      if (mode !== "now") return { results: rows.map((p) => ({ id: p.id, brandId: p.brand_id, ok: true })) };
      return { results: await Promise.all(rows.map(async (p) => ({ id: p.id, brandId: p.brand_id, ...(await publishPost(sb, p, ["draft"])) }))) };
    }
    case "ig_publish": {
      const p = await needPost(sb, c, b.id);
      await audit(sb, c.id, "ig_publish", { post_id: p.id, brand_id: p.brand_id });
      const r = await publishPost(sb, p, ["draft", "scheduled", "failed"]);
      if (!r.ok) throw new GbpError(400, r.error!);
      return r;
    }
    case "ig_unschedule": {
      const p = await needPost(sb, c, b.id);
      ck(await sb.from("ig_posts").update({ status: "draft", scheduled_at: null, updated_at: nowIso() }).eq("id", p.id).eq("status", "scheduled"));
      return { ok: true };
    }
    case "ig_delete": {
      const p = await needPost(sb, c, b.id);
      if (p.status === "published") bad("公開した投稿は、Instagramのアプリで消してください（この画面の記録は残ります）");
      if (p.status === "sending") bad("送信中です。少し待ってください");
      const gone = ck(await sb.from("ig_posts").delete().eq("id", p.id).in("status", ["draft", "scheduled", "failed"]).select("id")) as any[];
      if (!gone.length) bad("送信中です。少し待ってください");
      await audit(sb, c.id, "ig_delete", { post_id: p.id, brand_id: p.brand_id, was: p.status });
      return { ok: true };
    }
  }
  throw new GbpError(400, "不明な操作です");
}
