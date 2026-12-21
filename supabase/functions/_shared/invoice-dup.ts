// 重複判定の共通の考え方（2026-12-21 案・担当C）。純粋な関数だけ（DBに触らない）。
// 背景: 手で登録した請求書は amount（金額）が空で paid_amount（支払額）だけ入ることがあり、
//       「相手の金額」で比べる重複判定をすり抜けて、メールで届いた同じ請求書が「重複なし」になった。

export type DupRow = {
  id: string;
  invoice_number?: string | null;
  amount?: number | string | null;
  paid_amount?: number | string | null;
  jt?: number | string | null;            // 仕訳の下書きの合計（journal_draft.totals.invoice_total）
  due_date?: string | null;
  target_year_month?: string | null;
  invoice_status?: string | null;
  payment_status?: string | null;
  mf_journal_number?: string | number | null;
  created_at?: string | null;
  intake_source?: string | null;
};

const num = (x: unknown): number | null => {
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) && n !== 0 ? n : null;   // 0 は「無い」と同じに扱う
};

/** 比べるときの金額: 請求金額 → 支払額 → 仕訳下書きの合計 の順で最初に有るもの。 */
export const effAmount = (r: DupRow): number | null => num(r.amount) ?? num(r.paid_amount) ?? num(r.jt);

/** 相手がもう「進んだ」請求書か（支払済み・MF登録済み）。 */
export const isSettled = (r: DupRow): boolean => r.payment_status === "paid" || (r.mf_journal_number !== null && r.mf_journal_number !== undefined && r.mf_journal_number !== "");

/**
 * 直し②: 同じ取引先・同じ対象月・同じ金額の請求書があるか。
 * 既存の規則（同じ請求番号／同じ金額＋同じ期限）が判定できなかった場合の補い。誤って止めないための守り:
 *  - 請求番号が両方あって違うなら別の請求書（毎月同額の定期や、同じ月に2店舗分が来る場合）
 *  - 期限が両方あって違うなら別の請求書
 *  - 相手が支払済み/MF登録済みのとき（＝二重に払う・二重に仕訳する危険が大きい）だけ 'ng'
 *  - それ以外は 'warn'（止めずに知らせるだけ）
 *  - 相手が取消なら無視。対象月が無い側があれば判定しない
 */
export function sameMonthAmountDup(inv: DupRow, o: DupRow): "ng" | "warn" | null {
  if (o.invoice_status === "cancelled") return null;
  if (!inv.target_year_month || !o.target_year_month) return null;
  if (String(inv.target_year_month).slice(0, 7) !== String(o.target_year_month).slice(0, 7)) return null;
  const a = effAmount(inv), b = effAmount(o);
  if (a === null || b === null || a !== b) return null;
  if (inv.invoice_number && o.invoice_number && inv.invoice_number !== o.invoice_number) return null;
  if (inv.due_date && o.due_date && inv.due_date !== o.due_date) return null;
  return isSettled(o) ? "ng" : "warn";
}
