// 店の iPad の仕事（2026-12-31）。中身は core.ts。画面は store.html（お店）と store-hq.html（本部）
// 入り方: 店の端末の鍵（device。floor-api でつないだ物と同じ）＋本人の4けた、または本人のポータルのログイン
// デプロイ: npx supabase functions deploy store-work --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { corsHeaders, GbpError, jsonRes, svc } from "../_shared/gbp.ts";
import { verifiedUid } from "../_shared/auth-verify.ts";
import { handle } from "./core.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです", code: "input" }, 400); }
  const sb = svc();
  try {
    return jsonRes(req, await handle(sb, b ?? {}, () => verifiedUid(req, sb)));
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code || (e.status === 401 ? "login" : e.status === 403 ? "forbidden" : undefined) }, e.status);
    console.error("store-work", (e as Error)?.name, (e as Error)?.message);
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
