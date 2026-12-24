// 集客のInstagramの操作（2026-12-24）
// POST { action, ... }。action: ig_status / ig_connect_start / ig_disconnect / ig_posts / ig_save / ig_publish / ig_unschedule / ig_delete
// 中身は core.ts。action=tick は cron 専用（x-notify-secret）。
// Secrets: IG_APP_ID・IG_APP_SECRET・GBP_TOKEN_KEY（Googleと同じ鍵）・NOTIFY_SLACK_SECRET
// デプロイ: npx supabase functions deploy ig-api --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { corsHeaders, GbpError, gbpCaller, jsonRes, svc } from "../_shared/gbp.ts";
import { safeEqual } from "../_shared/auth-verify.ts";
import { handle, tick } from "./core.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです" }, 400); }
  const sb = svc();
  try {
    if (b?.action === "tick") {
      const secret = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
      if (!secret || !safeEqual((req.headers.get("x-notify-secret") ?? "").trim(), secret)) return jsonRes(req, { error: "forbidden" }, 403);
      return jsonRes(req, await tick(sb));
    }
    return jsonRes(req, await handle(sb, await gbpCaller(req, sb), b ?? {}));
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code }, e.status);
    console.error("ig-api", (e as Error)?.name); // 文にはURLが混ざることがあるので出さない
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
