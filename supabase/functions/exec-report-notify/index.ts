// =============================================================
// exec-report-notify — 役員日報を Slack に出す入口（2026-12-12 担当B・社長依頼・★ 未デプロイ ★）
//   親投稿「12/12（金）　役員日報」を営業日ごとに 1 件作り、日報 1 通ごとにスレッドへカード（本文＋既読／リアクション／コメントのボタン）を出す。
//   呼び出し元: DB 関数 exec_report_slack_send（notify_report_lark の中から。Lark の代わり）。本文は日報画面が作った文章（Lark に出していたものと同じ）。
//   送信は notify-slack 経由（台帳 notification_deliveries に 1 通ずつ残る）。ボタンの処理は slack-interact（_shared/exec-report-interact.ts）。
//
// 入力（POST・JSON）: { "op": "send", "report_id": "<uuid>", "body": "<日報の文章>", "channel_key": "<slack_channels.channel_key> または user:<users.id>（個人 DM）", "label": "<親投稿の表題・省略可>" } ／ { "op": "health" }
// 認証（どちらか）: Authorization: Bearer <service_role キー> ／ x-notify-secret: <NOTIFY_SLACK_SECRET>（DB の pg_net から）
// 二重送信しない: 親は (channel_key, 営業日) で 1 件・カードは dedupe_key（日報の id）で 1 通だけ。
// 失敗したら lark_log に記録する（Lark のときと同じ場所）。
// デプロイ（承認のあと）: cd ~/ns-portal-b && npx supabase functions deploy exec-report-notify --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// =============================================================
import { createClient } from "npm:@supabase/supabase-js@2";
import { parentText, parentBlocks, cardBlocks, cardText, threadKey, DEFAULT_LABEL } from "../_shared/exec-report.ts";

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function authorized(req: Request): boolean {
  const key = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
  const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (key && auth && timingSafeEqual(auth, key)) return true;
  const secret = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
  const hdr = (req.headers.get("x-notify-secret") ?? "").trim();
  return !!(secret && hdr && timingSafeEqual(secret, hdr));
}
// deno-lint-ignore no-explicit-any
async function sendSlack(body: Record<string, unknown>): Promise<any> {
  try {
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-slack`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    return await res.json().catch(() => ({ ok: false, error: "notify-slack の応答を読めません" }));
  } catch (e) {
    return { ok: false, error: "notify-slack を呼べません: " + String((e as Error)?.message ?? e).slice(0, 120) };
  }
}
// deno-lint-ignore no-explicit-any
async function fail(sb: any, why: string, text: string) {
  await sb.from("lark_log").insert({ ok: false, message: text.slice(0, 300), detail: ("役員日報→Slack: " + why).slice(0, 500) });
}

/** その営業日の親投稿の ts を返す（無ければ作る。同時に 3 人が出しても親は 1 件） */
// deno-lint-ignore no-explicit-any
async function ensureParent(sb: any, channelKey: string, reportDate: string, label: string, depth = 0): Promise<{ ts?: string; error?: string }> {
  if (depth > 2) return { error: "親投稿の席が取れません（exec_report_threads を確認）" };
  const key = { channel_key: threadKey(channelKey, label), report_date: reportDate };
  const claim = await sb.from("exec_report_threads").insert(key).select("channel_key");   // 先に席を取る（主キー重複＝他の人が作成中／作成済み）
  if (!claim.error) {
    const r = await sendSlack({ action: "send", channel_key: channelKey, text: parentText(reportDate, label), blocks: parentBlocks(reportDate, label),
      event: "exec_report_parent", dedupe_key: `execreport_parent:${key.channel_key}:${reportDate}` });
    if (!r?.ok || !r.ts) {
      await sb.from("exec_report_threads").delete().match(key).is("parent_ts", null);   // 席を返す（次の人が作り直せる）
      return { error: "親投稿を出せません: " + (r?.error ?? "不明") };
    }
    await sb.from("exec_report_threads").update({ parent_ts: r.ts }).match(key);
    return { ts: r.ts };
  }
  for (let i = 0; i < 12; i++) {   // 他の人が作っている最中 → 最大 約 9 秒待つ
    const { data } = await sb.from("exec_report_threads").select("parent_ts,created_at").match(key).maybeSingle();
    if (data?.parent_ts) return { ts: data.parent_ts };
    if (!data) return ensureParent(sb, channelKey, reportDate, label, depth + 1);   // 席が返された → 自分が作る
    await sleep(750);
  }
  return { error: "親投稿の作成を待ちきれませんでした" };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POSTのみ" }, 405);
  if (!authorized(req)) return json({ ok: false, error: "認証がありません" }, 401);
  // deno-lint-ignore no-explicit-any
  const b: any = await req.json().catch(() => ({}));
  if (b.op === "health") return json({ ok: true });
  if (b.op !== "send") return json({ ok: false, error: "op が不明です" }, 400);
  const sb = svc();
  const body = String(b.body ?? "").trim();
  const channelKey = String(b.channel_key ?? "").trim();
  const label = String(b.label ?? "").trim() || DEFAULT_LABEL;   // 親投稿の表題（個人 DM の追加分で使う。既定は「役員日報」）
  if (!UUID.test(String(b.report_id ?? "")) || !body || !channelKey) return json({ ok: false, error: "report_id・body・channel_key が必要です" }, 400);
  try {
    const { data: rp } = await sb.from("reports").select("id,kind,author_id,report_date").eq("id", b.report_id).maybeSingle();
    if (!rp || rp.kind !== "daily") { await fail(sb, "日報が見つかりません（または日報ではありません）", body); return json({ ok: false, error: "日報が見つかりません" }, 404); }
    if (channelKey.startsWith("user:")) {   // 個人 DM。Slack の紐付けがあるかは notify-slack が確かめる（無ければ失敗として記録される）
      if (!UUID.test(channelKey.slice(5))) { await fail(sb, "個人 DM の宛先が正しくありません", body); return json({ ok: false, error: "送り先が使えません" }, 422); }
    } else {
      const { data: ch } = await sb.from("slack_channels").select("slack_channel_id,is_active").eq("channel_key", channelKey).maybeSingle();
      if (!ch?.is_active || !ch.slack_channel_id) { await fail(sb, `送り先 ${channelKey} が使えません`, body); return json({ ok: false, error: "送り先が使えません" }, 422); }
    }

    const parent = await ensureParent(sb, channelKey, rp.report_date, label);
    if (!parent.ts) { await fail(sb, parent.error ?? "親投稿なし", body); return json({ ok: false, error: parent.error }, 502); }

    const nid = crypto.randomUUID();   // ボタンの値に入れるため、先に決める（二重送信のときは、既存の行の id が返る）
    const blocks = cardBlocks({ reportId: rp.id, notificationId: nid, body, tally: { readers: [], likers: [], comments: 0 } });
    const r = await sendSlack({ action: "send", notification_id: nid, channel_key: channelKey, thread_ts: parent.ts, text: cardText(body), blocks,
      event: "exec_report", dedupe_key: channelKey.startsWith("user:") ? `execreport:${rp.id}:${channelKey}` : `execreport:${rp.id}`, ref: { table: "reports", id: rp.id } });
    if (!r?.ok) { await fail(sb, "カードを出せません: " + (r?.error ?? "不明"), body); return json({ ok: false, error: r?.error }, 502); }
    return json({ ok: true, status: r.status ?? "sent" });
  } catch (e) {
    await fail(sb, "例外: " + String((e as Error)?.message ?? e), body);
    return json({ ok: false, error: "失敗しました" }, 500);
  }
});
