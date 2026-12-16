// 入金チェック（担当A・2026-12-11・社長 OK）。毎朝、前日分の「現金売上と ATM 入金」が、入金ルール（千円未満切り捨て・当日分か前日分）に合っているかを確かめ、
// 合わない店の一覧（Slack に送る文章）を返す。読み取り専用。Slack への送信は tori-dashboard の workflow（deposit-check.yml）が行う。
// 認証: 他の見張り番と同じ BQ_LOAD_TOKEN。対象の店は deposit_check_config（enabled=true）。
// 呼び出し: POST { token, date?: 'YYYY-MM-DD'（省略=昨日JST） }／DBの定期実行から: x-notify-secret ＋ { trigger: "pg_cron" }（17〜21時の毎時・店ごとの取込待ち保留・自分でSlack送信・1日1回）
import { createClient } from "npm:@supabase/supabase-js@2";
import { buildText, checkStoreMonth, type Day, type Hold } from "./calc.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-notify-secret",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const jstYesterday = () => {
  const n = new Date(Date.now() + 9 * 3600000 - 86400000);
  return n.toISOString().slice(0, 10);
};

const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);

async function evaluate(sb: any, date: string, viaCron: boolean) {
  const monthStart = date.slice(0, 7) + "-01";

  const { data: cfg, error: e1 } = await sb.from("deposit_check_config").select("store_id").eq("enabled", true);
  if (e1) throw new Error("config: " + e1.message);
  const ids = (cfg ?? []).map((c: any) => c.store_id);
  if (!ids.length) return { alerts: [] as { store: string; r: any }[], holds: [] as Hold[], checked: 0, skipped: [] as string[], logged: 0, logError: null as string | null };

  const [st, carry, daily, vars, opening] = await Promise.all([
    sb.from("stores").select("id, name, corporation_id").in("id", ids),
    sb.from("kd_deposit_carry_v").select("store_id, carry").eq("month_start", monthStart).in("store_id", ids),
    sb.from("kd_deposit_daily_v").select("store_id, date, cash_sales, deposit_amount").gte("date", monthStart).lte("date", date).in("store_id", ids).order("date"),
    sb.from("deposit_variances").select("store_id, variance_date, amount").lte("variance_date", date).in("store_id", ids),
    sb.from("deposit_opening_balances").select("store_id, as_of_date").in("store_id", ids),
  ]);
  for (const r of [st, carry, daily, vars, opening]) if (r.error) throw new Error(r.error.message);

  // 準備確認（cron経由のみ）。店ごと：PayPay夕方の取込の成功＋その日の現金売上がkdに反映済み（deposit_check_readiness）。台帳に見つからない店は「確認できない」。
  const notReady = new Map<string, { reason: string; waitable: boolean }>();
  if (viaCron) {
    const rd = await sb.rpc("deposit_check_readiness", { p_check_date: date });
    if (rd.error) throw new Error("readiness: " + rd.error.message);
    const seen = new Set<string>();
    for (const r of rd.data ?? []) { seen.add(r.store_id); if (!r.ready) notReady.set(r.store_id, { reason: r.reason ?? "取込待ち", waitable: !!r.waitable }); }
    for (const id of ids) if (!seen.has(id)) notReady.set(id, { reason: "口座の登録が見つからない（確認できない）", waitable: false });
  }
  const name = new Map((st.data ?? []).map((s: any) => [s.id, s.name]));
  const carryOf = new Map((carry.data ?? []).map((c: any) => [c.store_id, Number(c.carry) || 0]));
  const asOf = new Map((opening.data ?? []).map((o: any) => [o.store_id, o.as_of_date]));

  // 2026-12-16 社長決定: 入金チェックの法人は「賃貸借契約法人（無ければ運営法人）」だけ（運営法人の画面には出さない）。
  //   運営法人は期間表 store_corporation_periods（無ければ stores.corporation_id）。賃貸借の記録が無い店は、これまでと同じ値。
  const corpOf = new Map((st.data ?? []).map((x: any) => [x.id, x.corporation_id]));
  const per = await sb.from("store_corporation_periods").select("store_id, corporation_id, valid_from, valid_to").in("store_id", ids).lte("valid_from", date);
  const operatorOn = (sid: string): string | null => {
    const hit = (per.error ? [] : (per.data ?? [])).filter((p: any) => p.store_id === sid && (!p.valid_to || p.valid_to >= date)).sort((a: any, b: any) => String(b.valid_from).localeCompare(String(a.valid_from)))[0];
    return hit?.corporation_id ?? corpOf.get(sid) ?? null;
  };
  const leaseOn = async (sid: string): Promise<string | null> => {
    try { const r = await sb.rpc("store_lease_corp_for_view", { p_store: sid, p_date: date }); return r.error ? null : (r.data ?? null); } catch { return null; }
  };
  const logRows: any[] = [];
  const alerts: { store: string; r: any }[] = [];
  const skipped: string[] = [];
  const holds: Hold[] = [];
  let checked = 0;
  for (const c of cfg as any[]) {
    const sid = c.store_id;
    if (notReady.has(sid)) { const n = notReady.get(sid)!; holds.push({ store: name.get(sid) ?? sid, reason: n.reason, waitable: n.waitable }); continue; }
    const ao = asOf.get(sid);
    // 開始残高が月初より前に決まっていない店は、繰越が信用できないので見ない
    if (!ao || !(monthStart > ao) || !carryOf.has(sid)) { skipped.push(name.get(sid) ?? sid); continue; }
    const vrBefore = (vars.data ?? []).filter((v: any) => v.store_id === sid && v.variance_date < monthStart).reduce((a: number, v: any) => a + Number(v.amount), 0);
    const vrBy = new Map<string, number>();
    (vars.data ?? []).filter((v: any) => v.store_id === sid && v.variance_date >= monthStart).forEach((v: any) => vrBy.set(v.variance_date, (vrBy.get(v.variance_date) ?? 0) + Number(v.amount)));
    const days: Day[] = (daily.data ?? []).filter((d: any) => d.store_id === sid).map((d: any) => ({ date: d.date, cash: Number(d.cash_sales) || 0, dep: Number(d.deposit_amount) || 0, vr: vrBy.get(d.date) ?? 0 }));
    checked++;
    const res = checkStoreMonth((carryOf.get(sid) ?? 0) + vrBefore, days);
    const last = res.find((r) => r.date === date);
    if (last && last.mismatch) alerts.push({ store: name.get(sid) ?? "", r: last });
    // 結果を表に残す（本部の未処理ダッシュボードが「最新の要確認の店舗数」を法人別に数えるため・2026-12-15）
    if (last) logRows.push({ check_date: date, store_id: sid, corporation_id: (await leaseOn(sid)) ?? operatorOn(sid), mismatch: last.mismatch, deposit: last.dep, expected: last.expected, gap: last.gap });
  }
  // 記録に失敗しても、通知（要確認の一覧）は止めない
  let logged = 0, logError: string | null = null;
  if (logRows.length) {
    const up = await sb.from("deposit_check_log").upsert(logRows, { onConflict: "check_date,store_id" });
    if (up.error) logError = up.error.message; else logged = logRows.length;
  }
  alerts.sort((a, b) => a.store.localeCompare(b.store, "ja"));
  return { alerts, holds, checked, skipped, logged, logError };
}

// cron経由の1日分: 待てば直る保留がある間は待つ（最終回まで）。待っても直らない保留だけなら待たずに送る。送るのは1日1通まで・正常で保留も無い日は送らない。
async function runOne(sb: any, date: string, viaCron: boolean, lastSlot: boolean) {
  const r = await evaluate(sb, date, viaCron);
  const waiting = r.holds.some((h: Hold) => h.waitable);
  if (waiting && !lastSlot) return { date, waiting: r.holds.filter((h: Hold) => h.waitable).length, checked: r.checked, logged: r.logged };
  const text = r.alerts.length || r.holds.length ? buildText(date, r.alerts, r.holds) : "";
  let status = "ok", sendStatus: string | null = null;
  if (text) {
    const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-slack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
      body: JSON.stringify({ action: "send", channel_key: "hq.keiri_kanshi", source: "deposit-check", event: "deposit_check", text,
        dedupe_key: `deposit_check:${date}`, username: "入金チェック", icon_emoji: ":moneybag:", ref: { table: "deposit_check", id: date } }),
    });
    const out = await res.json().catch(() => ({}));
    sendStatus = out?.status ?? null;
    if (!(res.ok && out?.ok !== false)) throw new Error("slack送信失敗: " + (out?.error ?? res.status)); // 失敗時は印を付けない＝次の回（翌日の回も）でやり直す
    status = out?.status === "duplicate" ? "duplicate" : "sent"; // 重複で捨てられた時は「送った」と記録しない
  }
  const ins = await sb.from("deposit_check_runs").insert({ check_date: date, status, hold_stores: r.holds.length, note: lastSlot && r.holds.length ? "最終回に保留あり" : null });
  if (ins.error) throw new Error("runs記録: " + ins.error.message);
  return { date, status, sendStatus, checked: r.checked, logged: r.logged, alerts: r.alerts.length, holds: r.holds.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    let body: any = {};
    try { body = await req.json(); } catch { /* ボディなし */ }
    const token = body.token ?? new URL(req.url).searchParams.get("token") ?? "";
    const tk = Deno.env.get("BQ_LOAD_TOKEN");
    // 2026-12-17: DBの定期実行(pg_cron)からは x-notify-secret（=NOTIFY_SLACK_SECRET）で呼ぶ。この時だけ「取込の準備確認→Slack送信→1日1回の記録」まで自分で行う。
    // 従来の token 経由（GitHub手動実行・dry）は今までどおり「数えて結果を返すだけ」。
    const ns = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
    const viaCron = !!ns && (req.headers.get("x-notify-secret") ?? "").trim() === ns && body.trigger === "pg_cron";
    if (!viaCron && (!tk || token !== tk)) return json({ ok: false, error: "unauthorized" }, 401);

    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const jstNow = new Date(Date.now() + 9 * 3600000);
    const lastSlot = jstNow.getUTCHours() >= 21; // 17〜21時の毎時のうち、最後の回（21時台）

    if (viaCron) {
      // 前日の印が無ければ前日分も確かめる（最大3日前まで・古い日から）。古い日は待たずに結果を出す。
      const dates = [jstYesterday(), addDays(jstYesterday(), -1), addDays(jstYesterday(), -2), addDays(jstYesterday(), -3)];
      const done = await sb.from("deposit_check_runs").select("check_date").in("check_date", dates);
      if (done.error) throw new Error("runs: " + done.error.message);
      const doneSet = new Set((done.data ?? []).map((r: any) => r.check_date));
      const todo = dates.filter((d) => !doneSet.has(d)).sort();
      // 日ごとに分ける: 1日が失敗しても止めず、次の日へ進む（失敗した日は印が付かないので次の回で再試行・返事の errors に残す）
      const out: any[] = [], errors: { date: string; error: string }[] = [];
      for (const d of todo) {
        try { out.push(await runOne(sb, d, true, d === jstYesterday() ? lastSlot : true)); }
        catch (e) { errors.push({ date: d, error: String(e).slice(0, 200) }); }
      }
      return json({ ok: errors.length === 0, ran: todo.length, results: out, errors });
    }
    const date: string = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : jstYesterday();
    const r = await evaluate(sb, date, false);
    return json({ ok: true, date, checked: r.checked, skipped: r.skipped.length, logged: r.logged, logError: r.logError, alerts: r.alerts.map((a) => ({ store: a.store, ...a.r })), text: r.alerts.length ? buildText(date, r.alerts) : "" });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
