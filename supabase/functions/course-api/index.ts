// コース管理の操作（2026-12-24）
// POST { action, ... }。action: list / get / save / copy / delete / drink_save / drink_delete / preview / override_set / media_set /
//   mark_published / mark_removed / terms_add / term_cancel / log_get /
//   read_request / push_status / current_get / push_request / push_cancel / bulk_get / bulk_push / sort_get / sort_request / sort_save / import_preview / import_apply / import_plan /
//   login_list / login_save / login_delete / login_check / account_link / account_unlink /
//   photo_list / photo_add / photo_sort / photo_caption / photo_delete / photo_crop_save
// 環境変数 TABELOG_PUSH / GNAVI_PUSH が "on" のときだけ、その媒体への自動入力（push_request）を受ける
// 中身は core.ts。写真の置き場は gbp-api と同じ bucket gbp-media。
// デプロイ: npx supabase functions deploy course-api --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { corsHeaders, GbpError, gbpCaller, jsonRes, svc } from "../_shared/gbp.ts";
import { handle } from "./core.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです" }, 400); }
  const sb = svc();
  try {
    return jsonRes(req, await handle(sb, await gbpCaller(req, sb), b ?? {}));
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code }, e.status);
    console.error("course-api", (e as Error)?.name);
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
