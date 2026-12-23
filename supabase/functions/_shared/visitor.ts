// 同じ人の二度押しを見分けるための値。日替わりで、IPや端末の情報そのものは残さない（review-go・review-assist で使う）
export async function visitorHash(req: Request, ua: string): Promise<string | null> {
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
