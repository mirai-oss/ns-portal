// 現場の画面（店の iPad）の操作（2026-12-25）。中身は core.ts
// POST { action, device?, ... }。action: pair / me / day / start / serve / item / manuals / finish / edit / remove / not_course / dish_link / device_list / device_new / device_revoke
// 入り方: ポータルのログイン（社長・本部・チーム長・店長）か、店の端末の鍵（device）。端末は、つないだ1店か、登録した人（チーム長以上）が管理するお店
// デプロイ: npx supabase functions deploy floor-api --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { corsHeaders, GbpError, gbpCaller, jsonRes, svc } from "../_shared/gbp.ts";
import { handle } from "./core.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです", code: "input" }, 400); }
  const sb = svc();
  try {
    return jsonRes(req, await handle(sb, b ?? {}, () => gbpCaller(req, sb, true)));
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code || (e.status === 401 ? "login" : e.status === 403 ? "forbidden" : undefined) }, e.status);
    console.error("floor-api", (e as Error)?.name);
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
