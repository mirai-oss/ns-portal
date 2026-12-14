// Googleカレンダー連携: 接続の戻り（担当F・2026-12-14）
// Googleがブラウザごとここへ戻すため、Authorizationヘッダーが付かない → verify_jwt=false が必須（既存の *-oauth-callback と同じ）。
// 代わりに state（本人に結び付いた使い捨て）・PKCE・IDトークンのaud/hd/email_verified・許可された範囲の全付与を検証する。
// 戻り先URLは固定（リクエストから受け取らない）。エラーは理由コードだけを付けて画面へ戻す（詳細・トークンは出さない）。
// デプロイ: supabase functions deploy google-calendar-oauth-callback --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc
import {
  domainOf, emailAllowed, encryptToken, PORTAL_URL, readIdTokenClaims, REDIRECT_URI, SCOPES, sha256Hex, svc, userStillAllowed,
} from "../_shared/google-calendar.ts";

const back = (reason: string) =>
  new Response(null, { status: 302, headers: { Location: `${PORTAL_URL}?gcal=${reason === "ok" ? "ok" : "error&reason=" + reason}` } });

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  if (url.searchParams.get("error")) return back("denied");
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!code || !state) return back("bad_request");

  const sb = svc();
  // state: 未使用かつ期限内のものを1回だけ使う（used_atを条件付きで更新して取り合いを防ぐ）
  const sh = await sha256Hex(state);
  const { data: st } = await sb.from("google_calendar_oauth_states")
    .update({ used_at: new Date().toISOString() })
    .eq("state_hash", sh).is("used_at", null).gt("expires_at", new Date().toISOString())
    .select("user_id,code_verifier").maybeSingle();
  if (!st) return back("state");

  if (!(await userStillAllowed(sb, st.user_id))) return back("forbidden");

  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID") ?? "",
      client_secret: Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET") ?? "",
      code_verifier: st.code_verifier,
    }),
  });
  const tok = await tr.json().catch(() => ({}));
  if (!tr.ok || !tok.id_token) return back("token");

  const claims = readIdTokenClaims(tok.id_token);
  const email = String(claims?.email ?? "").toLowerCase();
  const hd = String(claims?.hd ?? "").toLowerCase();
  // aud=自分のクライアント・メール確認済み・Workspaceのドメイン(hd)が許可ドメイン・メールのドメインも許可ドメイン
  if (!claims || claims.aud !== Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID")
    || !["accounts.google.com", "https://accounts.google.com"].includes(String(claims.iss))
    || claims.email_verified !== true || !email || !emailAllowed(email) || !hd || !emailAllowed("x@" + hd) || domainOf(email) !== hd) {
    // 許可されていないアカウント: 渡されたトークンがあれば即失効してから戻す
    const t = tok.refresh_token ?? tok.access_token;
    if (t) await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t }) }).catch(() => {});
    return back("domain");
  }
  // 必要な許可がすべて付与されているか（一部だけ外された場合は接続しない）
  const granted = new Set(String(tok.scope ?? "").split(" "));
  if (!SCOPES.every((s) => granted.has(s))) {
    if (tok.refresh_token) await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: tok.refresh_token }) }).catch(() => {});
    return back("scope");
  }
  if (!tok.refresh_token) return back("no_refresh");

  const enc = await encryptToken(tok.refresh_token);
  // 以前と別のGoogleアカウントで接続し直した場合は、専用カレンダーの紐付けを引き継がない
  const { data: prev } = await sb.from("google_calendar_links").select("google_sub").eq("user_id", st.user_id).maybeSingle();
  const reset = prev && prev.google_sub !== String(claims.sub ?? "") ? { shift_calendar_id: null, shift_sync_enabled: false } : {};
  const { error } = await sb.from("google_calendar_links").upsert({
    ...reset,
    user_id: st.user_id, google_email: email, google_sub: String(claims.sub ?? ""),
    token_cipher: enc.cipher, key_version: enc.version, scopes: String(tok.scope),
    connected_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  if (error) return back("save");
  await sb.from("google_calendar_audit").insert({ user_id: st.user_id, action: "connect", detail: { domain: hd } });
  return back("ok");
});
