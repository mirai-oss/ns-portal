// Googleカレンダー連携: 接続の開始（担当F・2026-12-14）
// 呼び出し: ポータルの「カレンダー」画面から、ログイン中の本人が POST。戻り値の url へブラウザごと移動する。
// 守り: ログインはEF内でSupabase Authに照会して確認／stateは使い捨て・10分・本人に結び付け（DBにはハッシュだけ）／PKCE
// デプロイ: supabase functions deploy google-calendar-oauth-start --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc
//   （verify_jwt=false は既存EFと同じ運用。代わりにEF内で requireCaller がJWTを検証する）
import { corsHeaders, jsonRes, randomB64Url, REDIRECT_URI, requireCaller, SCOPES, sha256B64Url, sha256Hex, svc, allowedDomains } from "../_shared/google-calendar.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  const { caller, error, status } = await requireCaller(req);
  if (!caller) return jsonRes(req, { error }, status ?? 401);

  const clientId = Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID");
  if (!clientId || !Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET") || !Deno.env.get("GOOGLE_CALENDAR_TOKEN_KEY") || allowedDomains().length === 0) {
    return jsonRes(req, { error: "サーバーの設定が未完了です" }, 500);
  }
  const sb = svc();
  await sb.from("google_calendar_oauth_states").delete().lt("expires_at", new Date().toISOString()); // 期限切れの掃除

  const state = randomB64Url(32);
  const verifier = randomB64Url(48);
  const { error: ie } = await sb.from("google_calendar_oauth_states").insert({
    state_hash: await sha256Hex(state), user_id: caller.id, code_verifier: verifier,
  });
  if (ie) return jsonRes(req, { error: "開始できませんでした" }, 500);

  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state,
    code_challenge: await sha256B64Url(verifier),
    code_challenge_method: "S256",
  });
  const doms = allowedDomains();
  if (doms.length === 1) p.set("hd", doms[0]); // 画面の絞り込みのヒントのみ。本当の確認はcallback側（サーバー）で行う
  return jsonRes(req, { url: "https://accounts.google.com/o/oauth2/v2/auth?" + p.toString() });
});
