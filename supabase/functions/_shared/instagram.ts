// 集客のInstagram連携の共通部品（2026-12-24）
// 方針: トークン・秘密・URLの問い合わせ文字列は、戻り値にもログにも例外の文にも出さない。
// 権限の判定と暗号化は _shared/gbp.ts のものをそのまま使う（鍵は GBP_TOKEN_KEY）。
// deno-lint-ignore-file no-explicit-any
import { GBP_PAGE, GbpError } from "./gbp.ts";

export const IG_VER = "v27.0";
export const IG_GRAPH = "https://graph.instagram.com";
export const IG_SCOPES = ["instagram_business_basic", "instagram_business_content_publish"];
export const IG_REDIRECT = "https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/ig-oauth-callback";
export const IG_PAGE = GBP_PAGE; // 戻り先は固定（リクエストから受け取らない）
export const IG_PRIVACY = "https://mirai-oss.github.io/ns-portal/privacy.html";
export const RECONNECT = "Instagramとの接続が切れています。「サービス連携」からつなぎ直してください";

export const igReady = () => ["IG_APP_ID", "IG_APP_SECRET", "GBP_TOKEN_KEY"].every((k) => !!(Deno.env.get(k) ?? "").trim());

// auth=接続切れ ／ rejected=Instagramがはっきり断った ／ unknown=結果が分からない（通信切れ・相手の不調）
export class IgError extends GbpError {
  constructor(public kind: "auth" | "rejected" | "unknown", msg: string) { super(kind === "auth" ? 409 : kind === "rejected" ? 400 : 502, msg, kind === "auth" ? "reconnect" : ""); }
}

// Instagramとの通信。url には問い合わせ文字列を付けず、params で渡す（例外の文にURLが混ざらないように）
export async function igFetch(url: string, params: Record<string, string>, method: "GET" | "POST" = "GET"): Promise<{ json: any; text: string }> {
  let r: Response, text: string;
  try {
    const q = new URLSearchParams(params);
    r = await fetch(method === "GET" ? `${url}?${q}` : url, {
      method, ...(method === "POST" ? { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: q.toString() } : {}),
      signal: AbortSignal.timeout(20000),
    });
    text = await r.text();
  } catch (_) {
    throw new IgError("unknown", "Instagramに接続できませんでした。少し待ってやり直してください");
  }
  let j: any = null;
  try { j = JSON.parse(text); } catch (_) { /* 下で扱う */ }
  if (r.ok && j && !j.error) return { json: j, text };
  const e = j?.error ?? {};
  console.error("ig graph", r.status, Number(e.code ?? 0), Number(e.error_subcode ?? 0));
  if (r.status === 401 || e.code === 190) throw new IgError("auth", RECONNECT);
  if (r.status >= 400 && r.status < 500 && j && !e.is_transient) {
    const why = String(e.error_user_msg ?? "").replace(/https?:\/\/\S+/g, "").slice(0, 200);
    throw new IgError("rejected", "Instagramが受け付けませんでした" + (why ? "：" + why : `（番号 ${Number(e.code ?? r.status)}）`));
  }
  throw new IgError("unknown", "Instagram側の返事を確認できませんでした。少し待ってやり直してください");
}

// 大きな数字のIDは、JSON.parse すると下の桁が変わるので、元の文字から取り出す
export const rawId = (text: string, key: string) => text.match(new RegExp(`"${key}"\\s*:\\s*"?(\\d+)`))?.[1] ?? "";

// Metaからの signed_request（署名.中身）を確かめる。合わなければ null
export async function parseSignedRequest(signed: string, secret: string): Promise<{ userId: string } | null> {
  const [sig, payload, extra] = String(signed ?? "").split(".");
  if (!sig || !payload || extra !== undefined || !secret) return null;
  try {
    const un = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, un(sig), new TextEncoder().encode(payload))) return null;
    const text = new TextDecoder().decode(un(payload)), userId = rawId(text, "user_id");
    return userId ? { userId } : null;
  } catch (_) {
    return null;
  }
}
