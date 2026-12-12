// dep-comment-notify — 委託先が入金コメントを書いたとき、本部の Slack（入金チェックと同じ送り先 hq.keiri_kanshi）へ知らせる。
// 2026-12-13 管理ボード21番・担当A。呼び出し元: seisan-api（担当C）の addComment が、保存成功の直後に {comment_id} だけを POST する（失敗しても保存は成功のまま）。
// 認証: verify_jwt=有効＋関数内でも JWT の role が service_role か確認（それ以外は 403）。
// 通知に載せるもの: 店舗名・日付・件数・本部画面へのリンクだけ。本文・金額・口座・ログインIDは載せない（本文は信用しない入力）。
// 二重通知の防止: 同じ店舗×日付は 5 分に 1 回にまとめる（notify-slack の dedupe_key）。同じ comment_id の再呼び出しも同じ枠に入る。
import { createClient } from "npm:@supabase/supabase-js@2";

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const DASHBOARD_URL = "https://mirai-oss.github.io/tori-dashboard/";

function jwtRole(auth: string | null): string | null {
  try {
    const t = (auth ?? "").replace(/^Bearer\s+/i, "");
    const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return p?.role ?? null;
  } catch { return null; }
}

function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  // 認証: 呼び出し側の Bearer が、この関数の環境変数 SUPABASE_SERVICE_ROLE_KEY と完全一致（定数時間比較）、またはJWTの role が service_role。
  // （seisan-api の鍵が JWT でない形式でも通すため。2026-12-13 担当C指摘の403の修正）
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const mine = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!(sameSecret(bearer, mine) || jwtRole(req.headers.get("authorization")) === "service_role")) return json({ ok: false, error: "forbidden" }, 403);
  let id = "";
  try { id = String((await req.json())?.comment_id ?? ""); } catch { /* */ }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "bad comment_id" }, 400);

  const url = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const sb = createClient(url, key, { auth: { persistSession: false } });
  const { data: c, error } = await sb.from("settle_deposit_comments").select("id,store_id,comment_date,side,parent_id,created_at").eq("id", id).maybeSingle();
  if (error || !c) return json({ ok: false, error: "not found" }, 404);
  if (c.side !== "client") return json({ ok: true, sent: false, reason: "not a client comment" });   // 本部の返事は通知しない

  const { data: st } = await sb.from("stores").select("name").eq("id", c.store_id).maybeSingle();
  const date = String(c.comment_date).slice(0, 10);
  // この店舗・この日の未対応コメント数（件数だけ載せる）
  const { count } = await sb.from("settle_deposit_comments").select("id", { count: "exact", head: true })
    .eq("store_id", c.store_id).eq("comment_date", c.comment_date).eq("side", "client").is("resolved_at", null);
  const bucket = Math.floor(Date.now() / (5 * 60 * 1000));
  // 入金管理タブで、その店舗・その月を開くリンク（店舗名と月だけ。本文は入れない）
  const link = `${DASHBOARD_URL}?tab=deposit&store=${encodeURIComponent(st?.name ?? "")}&ym=${date.slice(0, 7)}`;
  const text = `💬 委託先から入金コメント: ${st?.name ?? "店舗"}・${date}（この日の未対応 ${count ?? 1}件）\n本部の入金管理で確認してください → ${link}`;
  const r = await fetch(`${url}/functions/v1/notify-slack`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      action: "send", channel_key: "hq.keiri_kanshi", source: "dep-comment-notify", event: "dep_comment", text,
      dedupe_key: `dep_comment:${c.store_id}:${date}:${bucket}`, username: "入金コメント", icon_emoji: ":speech_balloon:",
      ref: { table: "settle_deposit_comments", id },
    }),
  });
  const out = await r.json().catch(() => ({}));
  return json({ ok: r.ok && out?.ok !== false, sent: out?.status !== "duplicate", status: out?.status ?? null });
});
