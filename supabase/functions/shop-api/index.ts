// 店舗情報の操作（2026-12-26）。POST { action, ... }。action: list / get / save（push:true で媒体にも入れる）/ push / read
// 中身は core.ts、媒体ごとの違いは media.ts。
// デプロイ: npx supabase functions deploy shop-api --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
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
    console.error("shop-api", (e as Error)?.name);
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
