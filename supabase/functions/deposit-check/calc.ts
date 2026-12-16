// 入金チェックの計算（担当A・2026-12-11）。DBにも通信にも触れない純粋な関数（試験しやすくするため index.ts から分離）。
// ルール: 入金額 ＝ 千円未満を切り捨てた（小銭残高 ＋ 入金していない日の売上）。
//   lag=0 の店舗は「その日の売上まで」、lag=1 の店舗は「前日までの売上」を入金する。
//   差異（レジ金差異）は、その日の売上と同じ扱いで残高に足す。
export type Day = { date: string; cash: number; dep: number; vr: number };
export type Result = { date: string; dep: number; expected: number; gap: number; cumAfter: number; mismatch: boolean; bundled?: boolean };

const floor1000 = (n: number) => Math.floor(Math.max(n, 0) / 1000) * 1000;

// carry: 月初の繰越（レジ金差異の月初より前の分を含む）／days: 月初〜対象日の日別データ（日付昇順）
// 入金のタイミングは店・日によって「その日の売上まで」か「前日までの売上」かが変わるので、どちらかに合っていれば正しい入金とみなす。
// 両方に合わないときだけ要確認にし、表示する「合う額」は入金額に近いほうを使う。
export function checkStoreMonth(carry: number, days: Day[]): Result[] {
  let cum = carry;
  const out: Result[] = [];
  for (const d of days) {
    const before = cum;
    const e0 = floor1000(before + d.cash + d.vr); // その日の売上まで入金
    const e1 = floor1000(before);                 // 前日までの売上を入金
    const expected = Math.abs(d.dep - e0) <= Math.abs(d.dep - e1) ? e0 : e1;
    cum = before + d.cash + d.vr - d.dep;
    out.push({ date: d.date, dep: d.dep, expected, gap: d.dep - expected, cumAfter: cum, mismatch: d.dep > 0 && d.dep !== e0 && d.dep !== e1 });
  }
  return out;
}

// まとめ入金（2026-12-17）: 前日に入金が無く（dep=0）その分が「不足」で出ていて、当日の「多い」が前日の不足とちょうど同額のときは、
// 前日分とまとめて入金したものとして要確認から外す（bundled=true）。毎日同額ずれる、のような本当のずれは外れない（前日が入金0の場合だけ）。
export function applyBundledDeposits(res: Result[], days: Day[]): Result[] {
  return res.map((r, i) => {
    const p = res[i - 1], pd = days[i - 1];
    if (r.mismatch && p && pd && pd.dep === 0 && p.gap !== 0 && p.gap + r.gap === 0) return { ...r, mismatch: false, bundled: true };
    return r;
  });
}

const yen = (n: number) => Math.abs(Math.round(n)).toLocaleString("ja-JP") + "円";
export type Hold = { store: string; reason: string };
export function buildText(date: string, alerts: { store: string; r: Result }[], holds: Hold[] = []): string {
  const [, m, d] = date.split("-");
  const lines = alerts.map(({ store, r }) => {
    const what = r.gap > 0 ? `${yen(r.gap)} 多い` : `${yen(r.gap)} 少ない`;
    const bal = r.cumAfter < 0 ? `過剰入金 ${yen(r.cumAfter)}` : `小銭残高 ${yen(r.cumAfter)}`;
    return `・${store}：入金 ${yen(r.dep)}／合う額 ${yen(r.expected)}（${what}）／入金後の${bal}`;
  });
  const holdText = holds.length ? `\n※確認できなかった店（${holds.length}店）：${holds.map((h) => `${h.store}（${h.reason}）`).join("、")}` : "";
  if (!alerts.length) return `【入金チェック】${+m}/${+d} 分 ${holds.length}店は確認できませんでした${holdText}`;
  return `【入金チェック】${+m}/${+d} 分 要確認 ${alerts.length}店\n${lines.join("\n")}\n※入金管理で「＋差異」を入れて調整できます。次の入金は、この残高を引いた額にそろえてください。${holdText}`;
}
