// mf-journal-report の集計（純粋な関数・Deno専用の機能を使わない＝テストしやすい）
// MFの仕訳を、テナント×科目×補助科目×部門×月 ごとの「件数・借方または貸方の合計・取引先の種類」に集計する。摘要・取引先名は持たない。
// 合計金額は結果の表（DB・非公開）にだけ入る。Edge の返り値は summarize()（金額なし）だけ。

export const ACCOUNT_RE = /(地代|家賃|賃借料|役員報酬|役員給与)/;          // 勘定科目の名前
export const SUB_RE = /(共益|更新料|駐車|管理費)/;                           // 補助科目の名前（地代家賃に近い費用）
export const HQ_DEPT_RE = /(本社|本部|N-?Style|共通|管理部|法人)/i;           // 本社らしい部門名

const CORP_RE = /(株式会社|有限会社|合同会社|\(株\)|（株）|㈱|\(有\)|（有）|㈲|財団|組合)/;
export function partnerKind(name: unknown): "corp" | "person" | "none" {
  const s = String(name ?? "").trim();
  if (!s) return "none";
  return CORP_RE.test(s) ? "corp" : "person";
}

export type Item = { account: string; sub_account: string; dept: string; hq_like: boolean; month: string; side: "debit" | "credit"; count: number; total: number; partners: { corp: number; person: number; none: number } };
// 役員報酬・地代家賃系の仕訳1件ごとの記録（結果の表の中だけ。名前・摘要・取引先は持たない。返り値・ログには出さない）
export type ExecLine = { journal_id: string; number: string; date: string; month: string; dept: string; account: string; sub_account: string; side: "debit" | "credit"; amount: number };
export type Series = { account: string; dept: string; hq_like: boolean; months: number; first_month: string; last_month: string; same_amount: boolean; distinct_amounts: number };

export function aggregate(journals: any[]) {
  const items = new Map<string, Item>();
  const amounts = new Map<string, Set<number>>();       // account|dept → 金額の種類（借方）
  const monthsOf = new Map<string, Set<string>>();      // account|dept → 月
  const sums = new Map<string, Map<string, number>>();  // account|dept → 月ごとの借方合計（毎月同額かの判定に使う）
  let branchesScanned = 0;
  const execLines: ExecLine[] = [];
  for (const j of journals ?? []) {
    const month = String(j?.transaction_date ?? "").slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    for (const br of j?.branches ?? []) {
      branchesScanned++;
      for (const [side, s] of [["debit", br?.debitor], ["credit", br?.creditor]] as const) {
        if (!s) continue;
        const an = String(s.account_name ?? "");
        const sub = String(s.sub_account_name ?? "");
        if (!(ACCOUNT_RE.test(an) || (SUB_RE.test(sub) && /(家賃|地代|賃|費)/.test(an)))) continue;
        const dept = String(s.department_name ?? "").trim() || "(空欄)";
        const key = `${an}|${sub}|${dept}|${month}|${side}`;
        const it = items.get(key) ?? { account: an, sub_account: sub, dept, hq_like: dept === "(空欄)" || HQ_DEPT_RE.test(dept), month, side, count: 0, total: 0, partners: { corp: 0, person: 0, none: 0 } };
        execLines.push({ journal_id: String(j?.id ?? ""), number: String(j?.number ?? ""), date: String(j?.transaction_date ?? ""), month, dept, account: an, sub_account: sub, side, amount: Number(s.value ?? 0) });
        it.count++;
        it.total += Number(s.value ?? 0);   // 月ごとの合計（DBの結果の表にだけ保存する。連絡・ログ・Edgeの返り値には出さない）
        it.partners[partnerKind(s.trade_partner_name)]++;
        items.set(key, it);
        if (side === "debit") {
          const sk = `${an}|${dept}`;
          const mset = monthsOf.get(sk) ?? new Set<string>(); mset.add(month); monthsOf.set(sk, mset);
          const m = sums.get(sk) ?? new Map<string, number>(); m.set(month, (m.get(month) ?? 0) + Number(s.value ?? 0)); sums.set(sk, m);
        }
      }
    }
  }
  const series: Series[] = [];
  for (const [sk, mset] of monthsOf) {
    const [account, dept] = sk.split("|");
    const ms = [...mset].sort();
    const vals = new Set([...(sums.get(sk)?.values() ?? [])]);
    series.push({ account, dept, hq_like: dept === "(空欄)" || HQ_DEPT_RE.test(dept), months: ms.length, first_month: ms[0], last_month: ms[ms.length - 1], same_amount: vals.size === 1, distinct_amounts: vals.size });
  }
  void amounts;
  const list = [...items.values()].sort((a, b) => (a.account + a.sub_account + a.dept + a.month + a.side).localeCompare(b.account + b.sub_account + b.dept + b.month + b.side));
  series.sort((a, b) => (a.account + a.dept).localeCompare(b.account + b.dept));
  return { items: list, series, branches_scanned: branchesScanned, exec_lines: execLines.sort((a, b) => (a.date + String(a.number).padStart(12, "0")).localeCompare(b.date + String(b.number).padStart(12, "0"))) };
}

// Edge の返り値用（pg_net の応答に残る）。金額は入れない
export function summarize(tenant: string, journalsScanned: number, agg: { items: Item[] }) {
  return { tenant, ok: true, journals: journalsScanned, items: agg.items.length };
}
