// 入金チェック（担当A・2026-12-11・社長 OK）。毎朝、前日分の「現金売上と ATM 入金」が、入金ルール（千円未満切り捨て・当日分か前日分）に合っているかを確かめ、
// 合わない店の一覧（Slack に送る文章）を返す。読み取り専用。Slack への送信は tori-dashboard の workflow（deposit-check.yml）が行う。
// 認証: 他の見張り番と同じ BQ_LOAD_TOKEN。対象の店は deposit_check_config（enabled=true）。
// 呼び出し: POST { token, date?: 'YYYY-MM-DD'（省略=昨日JST） }
import { createClient } from "npm:@supabase/supabase-js@2";
import { buildText, checkStoreMonth, type Day } from "./calc.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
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
    if (!tk || token !== tk) return json({ ok: false, error: "unauthorized" }, 401);

    const date: string = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? "") ? body.date : jstYesterday();
    const monthStart = date.slice(0, 7) + "-01";
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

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
    let checked = 0;
    for (const c of cfg as any[]) {
      const sid = c.store_id;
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
    return json({ ok: true, date, checked, skipped: skipped.length, logged, logError, alerts: alerts.map((a) => ({ store: a.store, ...a.r })), text: alerts.length ? buildText(date, alerts) : "" });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
