// Googleカレンダー連携の共通部品（担当F・2026-12-14）
// 設計書: docs/設計書_Googleカレンダー連携_2026-12-14.md
// 方針: トークン・秘密は戻り値にもログにも出さない。権限の判定はすべてここ（サーバー側）で行う。
import { createClient } from "npm:@supabase/supabase-js@2";

export const REDIRECT_URI = "https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/google-calendar-oauth-callback";
export const PORTAL_URL = "https://mirai-oss.github.io/ns-portal/calendar.html"; // 戻り先は固定（リクエストから受け取らない）
export const SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email", // 接続の確認用（email / email_verified / hd）
  "https://www.googleapis.com/auth/calendar.events.owned",
  "https://www.googleapis.com/auth/calendar.app.created",
  "https://www.googleapis.com/auth/calendar.acls",
  "https://www.googleapis.com/auth/calendar.events.readonly", // 共有された人の予定を見るため（読み取りのみ）
];
export const PEER_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
// Googleの予定の色（colorId 1〜11）。空=予定表の既定色
export const COLOR_IDS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"];
export const ALLOWED_ROLES = ["CEO", "HQ", "TEAM"]; // 最初の対象（社長・本部・チーム長）＋マスター
export const SHIFT_CALENDAR_NAME = "N-Styleシフト";

export const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// ---- CORS（ポータルの公開元とローカル確認用だけ許可）----
export function corsHeaders(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  const ok = /^https:\/\/mirai-oss\.github\.io$/.test(o) || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o);
  return {
    "Access-Control-Allow-Origin": ok ? o : "https://mirai-oss.github.io",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
export const jsonRes = (req: Request, o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...corsHeaders(req), "Content-Type": "application/json" } });

// ---- 許可ドメイン（値はSupabase Secretsにだけ置く）----
export function allowedDomains(): string[] {
  return (Deno.env.get("GOOGLE_CALENDAR_ALLOWED_DOMAINS") ?? "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}
export function domainOf(email: string): string {
  const i = email.lastIndexOf("@");
  return i < 0 ? "" : email.slice(i + 1).trim().toLowerCase();
}
export function emailAllowed(email: string): boolean {
  const d = allowedDomains();
  return d.length > 0 && d.includes(domainOf(email));
}

// ---- 呼んだ人の確認（JWTはSupabase Authで検証。デコードだけで済ませない）----
export type Caller = { id: string; role: string; is_master: boolean; email: string };
export async function requireCaller(req: Request): Promise<{ caller?: Caller; error?: string; status?: number }> {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return { error: "ログインが必要です", status: 401 };
  const sb = svc();
  const { data: au, error: ae } = await sb.auth.getUser(jwt);
  if (ae || !au?.user) return { error: "ログインが無効です。入り直してください", status: 401 };
  const { data: u } = await sb.from("users").select("id,role,is_active,is_master,email").eq("id", au.user.id).maybeSingle();
  if (!u || !u.is_active) return { error: "この機能は使えません", status: 403 };
  if (!(u.is_master || ALLOWED_ROLES.includes(u.role))) return { error: "この機能は使えません", status: 403 };
  return { caller: { id: u.id, role: u.role, is_master: !!u.is_master, email: u.email ?? "" } };
}
export async function userStillAllowed(sb: ReturnType<typeof svc>, userId: string): Promise<boolean> {
  const { data: u } = await sb.from("users").select("role,is_active,is_master").eq("id", userId).maybeSingle();
  return !!u && !!u.is_active && !!(u.is_master || ALLOWED_ROLES.includes(u.role));
}

// ---- トークンの暗号化（AES-256-GCM・鍵は版で入れ替え可能）----
// 現行鍵=GOOGLE_CALENDAR_TOKEN_KEY（版=GOOGLE_CALENDAR_TOKEN_KEY_VERSION、未設定なら1）
// 旧鍵=GOOGLE_CALENDAR_TOKEN_KEY_PREV（版=現行-1）。再暗号化が全行終わるまで旧鍵を残す。
export function currentKeyVersion(): number {
  const v = parseInt(Deno.env.get("GOOGLE_CALENDAR_TOKEN_KEY_VERSION") ?? "1", 10);
  return Number.isFinite(v) && v > 0 ? v : 1;
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function importKey(version: number): Promise<CryptoKey> {
  const cur = currentKeyVersion();
  const raw = version === cur ? Deno.env.get("GOOGLE_CALENDAR_TOKEN_KEY")
    : version === cur - 1 ? Deno.env.get("GOOGLE_CALENDAR_TOKEN_KEY_PREV") : undefined;
  if (!raw) throw new Error("暗号化の鍵が見つかりません");
  const bytes = unb64(raw.trim());
  if (bytes.length !== 32) throw new Error("暗号化の鍵の長さが正しくありません");
  return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptToken(plain: string): Promise<{ cipher: string; version: number }> {
  const version = currentKeyVersion();
  const key = await importKey(version);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain)));
  const out = new Uint8Array(iv.length + ct.length); out.set(iv); out.set(ct, iv.length);
  return { cipher: b64(out), version };
}
export async function decryptToken(cipher: string, version: number): Promise<string> {
  const key = await importKey(version);
  const all = unb64(cipher);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, key, all.slice(12));
  return new TextDecoder().decode(pt);
}

// ---- ランダム・ハッシュ ----
export function randomB64Url(bytes = 32): string {
  return b64(crypto.getRandomValues(new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
export async function sha256B64Url(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return b64(d).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---- Googleとの通信 ----
export async function refreshAccessToken(refreshToken: string): Promise<{ ok: boolean; token?: string; invalid?: boolean }> {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: Deno.env.get("GOOGLE_CALENDAR_CLIENT_ID") ?? "",
      client_secret: Deno.env.get("GOOGLE_CALENDAR_CLIENT_SECRET") ?? "",
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.access_token) return { ok: true, token: j.access_token };
  return { ok: false, invalid: j?.error === "invalid_grant" };
}
export async function revokeToken(token: string): Promise<boolean> {
  const r = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  });
  await r.text().catch(() => "");
  return r.ok;
}
export async function gcal(token: string, path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: any }> {
  const r = await fetch("https://www.googleapis.com/calendar/v3" + path, {
    ...init,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const tx = await r.text();
  let body: any = null; try { body = tx ? JSON.parse(tx) : null; } catch (_) { /* 空 */ }
  return { ok: r.ok, status: r.status, body };
}
// IDトークン（Googleのトークン応答に含まれるもの）のclaimを読む。TLSで直接受け取った値なので署名検証は省略可（Google公式の案内）。
export function readIdTokenClaims(idToken: string): Record<string, any> | null {
  try {
    const p = idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(p), (c) => c.charCodeAt(0))));
  } catch (_) { return null; }
}
