// 集客: 口コミURLの入口（2026-12-23）。開いた記録を残して、Google の口コミ投稿画面へ転送する。
// お客様が開くのでログイン不要（verify_jwt=false）・GET だけ。IPや端末の情報そのものは保存・記録しない。
// 転送先は DB の place_id からだけ作る（リクエストから受け取らない）。
// デプロイ: npx supabase functions deploy review-go --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
import { type Sb, svc } from "../_shared/gbp.ts";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const text = (msg: string, status: number) => new Response(msg, { status, headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
const NOT_FOUND = "このURLは使えません。お手数ですが、お店のスタッフにお声がけください。";
// LINEアプリ内のブラウザ（"Line/…"）は人なので数える。LINEのプレビューは facebookexternalhit / line-poker
const BOT = /bot|crawl|spider|preview|facebookexternalhit|line-poker|curl|wget|python-requests|headless/i;

async function visitorHash(req: Request, ua: string): Promise<string | null> {
  const seed = (Deno.env.get("GBP_TOKEN_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (!seed) return null;
  const enc = new TextEncoder();
  const hmac = async (key: BufferSource, data: string) =>
    new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(data)));
  const ip = req.headers.get("cf-connecting-ip") ?? (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const sig = await hmac(await hmac(enc.encode(seed), "review-go visitor"), `${day}|${ip}|${ua}`);
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function record(sb: Sb, req: Request, linkId: string): Promise<void> {
  const ua = req.headers.get("user-agent") ?? "";
  const hash = await visitorHash(req, ua);
  let counted = !!ua && !BOT.test(ua);
  if (counted && hash) {
    const { data } = await sb.from("review_link_clicks").select("id").eq("link_id", linkId).eq("visitor_hash", hash).eq("counted", true)
      .gte("clicked_at", new Date(Date.now() - 10 * 60e3).toISOString()).limit(1);
    if (data?.length) counted = false;
  }
  const { error } = await sb.from("review_link_clicks").insert({ link_id: linkId, visitor_hash: hash, counted });
  if (error) console.error("review-go record", error.code);
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET" && req.method !== "HEAD") return text("このURLは、そのまま開いてください。", 405);
  // misemieru.com からの転送では、LINE や Instagram が付けた「?fbclid=…」が番号の後ろに続くことがある
  const code = /^([A-Za-z0-9]{10})(?:[?&\/#].*)?$/.exec(new URL(req.url).searchParams.get("c") ?? "")?.[1];
  if (!code) return text(NOT_FOUND, 404);
  const sb = svc();
  const { data, error } = await sb.from("review_links").select("id,is_active,shukyaku_brands!inner(place_id,is_active)").eq("code", code).maybeSingle();
  if (error) { console.error("review-go lookup", error.code); return text("ただいま混み合っています。少し待ってもう一度開いてください。", 503); }
  // deno-lint-ignore no-explicit-any
  const brand = (data as any)?.shukyaku_brands;
  if (!data?.is_active || !brand?.is_active || !brand.place_id) return text(NOT_FOUND, 404);
  if (req.method === "GET") {
    // 記録に失敗しても、遅くても、必ず転送する
    try {
      await Promise.race([record(sb, req, data.id), new Promise((ok) => setTimeout(ok, 2000))]);
    } catch (e) { console.error("review-go record", (e as Error)?.name); }
  }
  return new Response(null, { status: 302, headers: { ...HEADERS, Location: `https://search.google.com/local/writereview?placeid=${encodeURIComponent(brand.place_id)}` } });
});
