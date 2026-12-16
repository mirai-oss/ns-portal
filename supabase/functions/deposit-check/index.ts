// 入金チェック（担当A・2026-12-11・社長 OK）。毎朝、前日分の「現金売上と ATM 入金」が、入金ルール（千円未満切り捨て・当日分か前日分）に合っているかを確かめ、
// 合わない店の一覧（Slack に送る文章）を返す。読み取り専用。Slack への送信は tori-dashboard の workflow（deposit-check.yml）が行う。
// 認証: 他の見張り番と同じ BQ_LOAD_TOKEN。対象の店は deposit_check_config（enabled=true）。
// 呼び出し: POST { token, date?: 'YYYY-MM-DD'（省略=昨日JST） }／DBの定期実行から: x-notify-secret ＋ { trigger: "pg_cron" }（17〜21時の毎時・店ごとの取込待ち保留・自分でSlack送信・1日1回）
import { createClient } from "npm:@supabase/supabase-js@2";
import { applyBundledDeposits, buildText, checkStoreMonth, type Day, type Hold } from "./calc.ts";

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

    const date: string = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : jstYesterday();
    const monthStart = date.slice(0, 7) + "-01";
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const jstNow = new Date(Date.now() + 9 * 3600000);
    const todayJst = jstNow.toISOString().slice(0, 10);
    const lastSlot = jstNow.getUTCHours() >= 21; // 17〜21時の毎時のうち、最後の回（21時台）
    if (viaCron) {
      const done = await sb.from("deposit_check_runs").select("status").eq("check_date", date).maybeSingle();
      if (done.error) throw new Error("runs: " + done.error.message);
      if (done.data) return json({ ok: true, date, skipped: "already_done", status: done.data.status });
    }

    const { data: cfg, error: e1 } = await sb.from("deposit_check_config").select("store_id").eq("enabled", true);
    if (e1) throw new Error("config: " + e1.message);
    const ids = (cfg ?? []).map((c: any) => c.store_id);
    if (!ids.length) return json({ ok: true, date, checked: 0, alerts: [], text: "" });

    const [st, carry, daily, vars, opening] = await Promise.all([
      sb.from("stores").select("id, name, corporation_id").in("id", ids),
      sb.from("kd_deposit_carry_v").select("store_id, carry").eq("month_start", monthStart).in("store_id", ids),
      sb.from("kd_deposit_daily_v").select("store_id, date, cash_sales, deposit_amount").gte("date", monthStart).lte("date", date).in("store_id", ids).order("date"),
      sb.from("deposit_variances").select("store_id, variance_date, amount").lte("variance_date", date).in("store_id", ids),
      sb.from("deposit_opening_balances").select("store_id, as_of_date").in("store_id", ids),
    ]);
    for (const r of [st, carry, daily, vars, opening]) if (r.error) throw new Error(r.error.message);

    // 取込の準備確認（cron経由のみ）。店ごと：その店の入金が入る取込（口座の台帳→系→取込ジョブ）の当日の成功が条件。台帳に見つからない店は「確認できない」。
    const notReady = new Map<string, string>();
    if (viaCron) {
      const rd = await sb.rpc("deposit_check_readiness", { p_run_date: todayJst });
      if (rd.error) throw new Error("readiness: " + rd.error.message);
      const seen = new Set<string>();
      for (const r of rd.data ?? []) { seen.add(r.store_id); if (!r.ready) notReady.set(r.store_id, r.reason ?? "PayPay取込待ち"); }
      for (const id of ids) if (!seen.has(id)) notReady.set(id, "口座の登録が見つからない（確認できない）");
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
      if (notReady.has(sid)) { holds.push({ store: name.get(sid) ?? sid, reason: notReady.get(sid)! }); continue; }
      const ao = asOf.get(sid);
      // 開始残高が月初より前に決まっていない店は、繰越が信用できないので見ない
      if (!ao || !(monthStart > ao) || !carryOf.has(sid)) { skipped.push(name.get(sid) ?? sid); continue; }
      const vrBefore = (vars.data ?? []).filter((v: any) => v.store_id === sid && v.variance_date < monthStart).reduce((a: number, v: any) => a + Number(v.amount), 0);
      const vrBy = new Map<string, number>();
      (vars.data ?? []).filter((v: any) => v.store_id === sid && v.variance_date >= monthStart).forEach((v: any) => vrBy.set(v.variance_date, (vrBy.get(v.variance_date) ?? 0) + Number(v.amount)));
      const days: Day[] = (daily.data ?? []).filter((d: any) => d.store_id === sid).map((d: any) => ({ date: d.date, cash: Number(d.cash_sales) || 0, dep: Number(d.deposit_amount) || 0, vr: vrBy.get(d.date) ?? 0 }));
      checked++;
      const res = applyBundledDeposits(checkStoreMonth((carryOf.get(sid) ?? 0) + vrBefore, days), days);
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
    if (viaCron) {
      // 保留の店がある間は待つ（最後の回=21時台までは送らない）。送るのは1日1通まで・正常で保留も無い日は送らない。
      if (holds.length && !lastSlot) return json({ ok: true, date, waiting: holds.length, checked, logged, logError });
      const text = alerts.length || holds.length ? buildText(date, alerts, holds) : "";
      let sent = false, sendStatus: string | null = null;
      if (text) {
        const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-slack`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
          body: JSON.stringify({ action: "send", channel_key: "hq.keiri_kanshi", source: "deposit-check", event: "deposit_check", text,
            dedupe_key: `deposit_check:${date}`, username: "入金チェック", icon_emoji: ":moneybag:", ref: { table: "deposit_check", id: date } }),
        });
        const out = await r.json().catch(() => ({}));
        sendStatus = out?.status ?? null;
        if (!(r.ok && out?.ok !== false)) throw new Error("slack送信失敗: " + (out?.error ?? r.status)); // 失敗時は記録せず次の回で再試行
        sent = out?.status !== "duplicate";
      }
      const ins = await sb.from("deposit_check_runs").insert({ check_date: date, status: text ? "sent" : "ok", hold_stores: holds.length, note: lastSlot && holds.length ? "最終回に保留あり" : null });
      if (ins.error) throw new Error("runs記録: " + ins.error.message);
      return json({ ok: true, date, checked, logged, logError, alerts: alerts.length, holds: holds.length, sent, sendStatus });
    }
    return json({ ok: true, date, checked, skipped: skipped.length, logged, logError, alerts: alerts.map((a) => ({ store: a.store, ...a.r })), text: alerts.length ? buildText(date, alerts) : "" });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
