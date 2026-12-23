// 集客: Googleアカウント連携の戻り（2026-12-23）
// Googleがブラウザごと戻すため Authorization が付かない → verify_jwt=false。代わりに state（本人に結び付いた使い捨て・10分）・PKCE・IDトークンのaud・許可範囲を確かめる。
// デプロイ: npx supabase functions deploy gbp-oauth-callback --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
import { readIdTokenClaims } from "../_shared/google-calendar.ts";
import { callerOf, encryptGbp, GBP_PAGE, GBP_REDIRECT, GBP_SCOPE, revokeToken, sha256Hex, svc } from "../_shared/gbp.ts";

const back = (reason: string) =>
  new Response(null, { status: 302, headers: { Location: `${GBP_PAGE}?gbp=${reason === "ok" ? "ok" : "error&reason=" + reason}` } });

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  if (url.searchParams.get("error")) return back("denied");
  const code = url.searchParams.get("code") ?? "", state = url.searchParams.get("state") ?? "";
  if (!code || !state) return back("bad_request");
  const sb = svc(), now = new Date().toISOString();
  const { data: st } = await sb.from("gbp_oauth_states").update({ used_at: now })
    .eq("state_hash", await sha256Hex(state)).is("used_at", null).gt("expires_at", now)
    .select("user_id,code_verifier,corporation_id").maybeSingle();
  if (!st) return back("state");
  let who: Awaited<ReturnType<typeof callerOf>>;
  try { who = await callerOf(sb, st.user_id); } catch (_) { return back("forbidden"); }
  if (!who.admin || !st.corporation_id || !who.corpIds.includes(st.corporation_id)) return back("forbidden");

  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: GBP_REDIRECT, code_verifier: st.code_verifier,
      client_id: Deno.env.get("GBP_CLIENT_ID") ?? "", client_secret: Deno.env.get("GBP_CLIENT_SECRET") ?? "",
    }),
  });
  const tok = await tr.json().catch(() => ({}));
  if (!tr.ok || !tok.id_token) return back("token");
  const drop = async (reason: string) => { const t = tok.refresh_token ?? tok.access_token; if (t) await revokeToken(t).catch(() => false); return back(reason); };
  const c = readIdTokenClaims(tok.id_token);
  const email = String(c?.email ?? "").toLowerCase(), sub = String(c?.sub ?? "");
  if (!c || c.aud !== Deno.env.get("GBP_CLIENT_ID") || !["accounts.google.com", "https://accounts.google.com"].includes(String(c.iss))
    || c.email_verified !== true || !email || !sub) return await drop("account");
  if (!String(tok.scope ?? "").split(" ").includes(GBP_SCOPE)) return await drop("scope");
  if (!tok.refresh_token) return back("no_refresh");

  const { data: prev, error: prevErr } = await sb.from("gbp_connections").select("corporation_id").eq("provider", "google").eq("account_sub", sub).maybeSingle();
  if (prevErr) return back("save");
  // ほかの法人がつないでいるアカウントは、つなぎ直しで持ち主を変えさせない（失効もさせない＝相手の接続が切れるため）
  if (prev && !who.master && !(prev.corporation_id && who.corpIds.includes(prev.corporation_id))) return back("other_corp");
  const { data: row, error } = await sb.from("gbp_connections").upsert({
    provider: "google", account_email: email, account_sub: sub, corporation_id: st.corporation_id,
    token_cipher: await encryptGbp(tok.refresh_token), scopes: String(tok.scope), status: "active", connected_by: st.user_id, connected_at: now, last_error: null,
  }, { onConflict: "provider,account_sub" }).select("id").single();
  if (error) return await drop("save");
  await sb.from("gbp_audit").insert({ user_id: st.user_id, action: "connect", detail: { connection_id: row.id } });
  return back("ok");
});
