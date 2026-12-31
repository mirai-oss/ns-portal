// 店の iPad の仕事（2026-12-31）。中身は core.ts。画面は store.html（お店）と store-hq.html（本部）
// 入り方: 店の端末の鍵（device。floor-api でつないだ物と同じ）＋本人の4けた、または本人のポータルのログイン
// デプロイ: npx supabase functions deploy store-work --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { corsHeaders, GbpError, jsonRes, svc } from "../_shared/gbp.ts";
import { safeEqual, verifiedUid } from "../_shared/auth-verify.ts";
import { handle } from "./core.ts";
import { type Ev, run, tick } from "./slack.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
const later = (p: Promise<unknown>) => { const q = p.catch((e) => console.error("store-work slack", (e as Error)?.message)); if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(q); };
// サーバーどうし（定期実行・Slack のボタン）。合言葉があるときだけ、as_user の人として動く
const inner = (req: Request): boolean => { const s = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim(), h = (req.headers.get("x-notify-secret") ?? "").trim(); return !!s && !!h && safeEqual(s, h); };

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです", code: "input" }, 400); }
  const sb = svc();
  try {
    const srv = inner(req), evs: Ev[] = [];
    if (b?.action === "tick") { if (!srv) return jsonRes(req, { error: "forbidden" }, 403); later(tick(sb)); return jsonRes(req, { ok: true }); }
    if (b?.action === "test") { if (!srv) return jsonRes(req, { error: "forbidden" }, 403); later(run(sb, Array.isArray(b.evs) ? b.evs.slice(0, 5) : [], { force: true, mark: "【テスト】" })); return jsonRes(req, { ok: true }); } // 試しの通知（スイッチに関係なく出す）
    const out = await handle(sb, b ?? {}, () => srv && b.as_user ? Promise.resolve(String(b.as_user)) : verifiedUid(req, sb), new Date(), (e) => evs.push(e));
    later(run(sb, evs)); // Slack が遅くても・失敗しても、お店の画面は待たせない
    return jsonRes(req, out);
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code || (e.status === 401 ? "login" : e.status === 403 ? "forbidden" : undefined) }, e.status);
    console.error("store-work", (e as Error)?.name, (e as Error)?.message);
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
