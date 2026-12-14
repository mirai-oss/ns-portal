// MF事業者ごとの会計期間の期首月と、仕訳の取得範囲を会計期間ごとに分割する部品（2026-10-17・担当C）
// MFの仕訳一覧APIは、日付の範囲が会計期間をまたぐ／どの期間にも入らないとエラーになる（invalid_query_parameter_value）。
// 実機確認: トーホー=4月・N-Style=8月・LiveGate=11月（2025-10〜11の範囲だけエラー）。
export const FISCAL_YEAR_START_MONTH: Record<string, number> = { default: 4, nstyle: 8, livegate: 11, sk: 3 };
export function fiscalStartMonth(tenant: string): number { return FISCAL_YEAR_START_MONTH[tenant] ?? 4; }
/** start〜end（YYYY-MM-DD）を、会計期間の切れ目で分けた範囲の一覧にする（古い順） */
export function splitByFiscalYear(tenant: string, start: string, end: string): { start: string; end: string }[] {
  const sm = fiscalStartMonth(tenant);
  const out: { start: string; end: string }[] = [];
  let cur = start;
  while (cur <= end) {
    const y = Number(cur.slice(0, 4)), m = Number(cur.slice(5, 7));
    const fyStartYear = m >= sm ? y : y - 1;                      // この日を含む会計期間の開始年
    const nextStart = `${fyStartYear + 1}-${String(sm).padStart(2, "0")}-01`;   // 次の会計期間の初日
    const lastDay = new Date(Date.parse(nextStart) - 86400e3).toISOString().slice(0, 10);
    const e = lastDay < end ? lastDay : end;
    out.push({ start: cur, end: e });
    cur = nextStart;
  }
  return out;
}

/**
 * 決算を過ぎた前期の日付での仕訳登録のガード（2026-12-15・社長指示）
 *  - 今期（今日を含む会計期間）の日付 → ok
 *  - 前期以前の日付で、申告期限（前期の決算月の翌々月の末日）までは warn（登録前に確認。確認すれば登録できる）
 *  - 申告期限を過ぎた前期以前の日付は locked（登録できない）
 *  today / txDate は YYYY-MM-DD（日本時間の日付）。日付が読めないときは ok（従来どおり。MF側のチェックに任せる）
 */
export type PeriodGuard = { status: "ok" | "warn" | "locked"; period_end?: string; deadline?: string };
export function periodGuard(tenant: string, txDate: string | null | undefined, today: string): PeriodGuard {
  const d = String(txDate ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return { status: "ok" };
  const sm = fiscalStartMonth(tenant);
  const startYearOf = (s: string) => (Number(s.slice(5, 7)) >= sm ? Number(s.slice(0, 4)) : Number(s.slice(0, 4)) - 1);
  const dy = startYearOf(d);
  if (dy >= startYearOf(today)) return { status: "ok" };   // 今期（または先の期）
  const nextStart = new Date(Date.UTC(dy + 1, sm - 1, 1));
  const periodEnd = new Date(nextStart.getTime() - 86400e3);                 // 期末日
  const deadline = new Date(Date.UTC(periodEnd.getUTCFullYear(), periodEnd.getUTCMonth() + 3, 0));  // 決算月の翌々月の末日
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  return { status: today > iso(deadline) ? "locked" : "warn", period_end: iso(periodEnd), deadline: iso(deadline) };
}
