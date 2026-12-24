// ig-oauth-callback の中身（テストできるように分けてある）
// deno-lint-ignore-file no-explicit-any
import { callerOf, encryptGbp, type Sb, sha256Hex } from "../_shared/gbp.ts";
import { IG_GRAPH, IG_PAGE, IG_PRIVACY, IG_REDIRECT, IG_SCOPES, IG_VER, igFetch, igReady, parseSignedRequest, rawId } from "../_shared/instagram.ts";

const back = (reason: string) =>
  new Response(null, { status: 302, headers: { Location: `${IG_PAGE}?ig=${reason === "ok" ? "ok" : "error&reason=" + reason}` } });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });

// Metaからの「連携解除」（?deauthorize=1）と「データ削除の依頼」（?delete=1）
async function fromMeta(sb: Sb, req: Request, url: URL): Promise<Response> {
  const del = url.searchParams.has("delete");
  if (!del && !url.searchParams.has("deauthorize")) return json({ error: "bad request" }, 400);
  let signed = "";
  try { signed = new URLSearchParams(await req.text()).get("signed_request") ?? ""; } catch (_) { /* 下で 400 */ }
  const x = await parseSignedRequest(signed, (Deno.env.get("IG_APP_SECRET") ?? "").trim());
  if (!x) return json({ error: "bad signature" }, 400);
  const code = crypto.randomUUID().replace(/-/g, "");
  const up = { token_cipher: null, status: "disconnected", ...(del ? { username: null, name: null, followers_count: null, media_count: null, stats_at: null, ig_user_id: null, app_user_id: null } : {}) };
  const { data, error } = await sb.from("ig_accounts").update(up).or(`ig_user_id.eq.${x.userId},app_user_id.eq.${x.userId}`).select("brand_id");
  if (error) return json({ error: "failed" }, 500); // Metaに送り直してもらう
  await sb.from("gbp_audit").insert({ user_id: null, action: del ? "ig_data_delete" : "ig_deauthorize", detail: { brand_ids: (data ?? []).map((r: any) => r.brand_id), ...(del ? { confirmation_code: code } : {}) } });
  return del ? json({ url: IG_PRIVACY, confirmation_code: code }) : json({ ok: true });
}

export async function callback(sb: Sb, req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "POST") return await fromMeta(sb, req, url);
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (url.searchParams.get("error")) return back("denied");
  const code = (url.searchParams.get("code") ?? "").replace(/#_$/, ""), state = url.searchParams.get("state") ?? "";
  if (!code || !state) return back("bad_request");
  if (!igReady()) return back("not_ready");
  const now = new Date().toISOString();
  const { data: st } = await sb.from("ig_oauth_states").update({ used_at: now })
    .eq("state_hash", await sha256Hex(state)).is("used_at", null).gt("expires_at", now)
    .select("user_id,brand_id").maybeSingle();
  if (!st) return back("state");
  let who: Awaited<ReturnType<typeof callerOf>>;
  try { who = await callerOf(sb, st.user_id); } catch (_) { return back("forbidden"); }
  const { data: brand } = await sb.from("shukyaku_brands").select("store_id").eq("id", st.brand_id).maybeSingle();
  if (!who.admin || !brand || !who.storeIds.includes(brand.store_id)) return back("forbidden");

  const secret = Deno.env.get("IG_APP_SECRET")!.trim();
  let token: string, expiresIn: number, scopes: string[], me: any, igUserId: string, appUserId: string;
  try {
    const first = await igFetch("https://api.instagram.com/oauth/access_token", { client_id: Deno.env.get("IG_APP_ID")!.trim(), client_secret: secret, grant_type: "authorization_code", redirect_uri: IG_REDIRECT, code }, "POST");
    const tok = first.json.data?.[0] ?? first.json;
    if (!tok.access_token) return back("token");
    scopes = (Array.isArray(tok.permissions) ? tok.permissions : String(tok.permissions ?? "").split(",")).map((s: unknown) => String(s).trim()).filter(Boolean);
    if (!IG_SCOPES.every((s) => scopes.includes(s))) return back("scope");
    const long = (await igFetch(`${IG_GRAPH}/access_token`, { grant_type: "ig_exchange_token", client_secret: secret, access_token: String(tok.access_token) })).json;
    if (!long.access_token) return back("token");
    token = String(long.access_token); expiresIn = Number(long.expires_in ?? 5184000);
    const r = await igFetch(`${IG_GRAPH}/${IG_VER}/me`, { fields: "user_id,username,name,account_type,followers_count,media_count", access_token: token });
    me = r.json.data?.[0] ?? r.json;
    igUserId = rawId(r.text, "user_id");
    appUserId = rawId(r.text, "id") || rawId(first.text, "user_id");
  } catch (_) { return back("token"); }
  if (!["BUSINESS", "MEDIA_CREATOR"].includes(String(me.account_type ?? "").toUpperCase())) return back("account_type");
  if (!igUserId) return back("token");

  // ほかの看板につながっているアカウントは、黙って付け替えない
  const { data: same, error: sameErr } = await sb.from("ig_accounts").select("id,brand_id,status").eq("ig_user_id", igUserId);
  if (sameErr) return back("save");
  const others = (same ?? []).filter((x: any) => x.brand_id !== st.brand_id);
  if (others.some((x: any) => x.status !== "disconnected")) return back("other_brand");
  for (const x of others) await sb.from("ig_accounts").update({ ig_user_id: null, app_user_id: null }).eq("id", x.id).eq("status", "disconnected");
  const { error } = await sb.from("ig_accounts").upsert({
    brand_id: st.brand_id, ig_user_id: igUserId, app_user_id: appUserId || null, username: me.username ?? null, name: me.name ?? null,
    token_cipher: await encryptGbp(token), scopes: scopes.join(","), token_expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(), token_refreshed_at: now,
    status: "active", followers_count: me.followers_count ?? null, media_count: me.media_count ?? null, stats_at: now, connected_by: st.user_id, connected_at: now, last_error: null,
  }, { onConflict: "brand_id" });
  if (error) return back("save");
  await sb.from("gbp_audit").insert({ user_id: st.user_id, action: "ig_connect", detail: { brand_id: st.brand_id } });
  return back("ok");
}
