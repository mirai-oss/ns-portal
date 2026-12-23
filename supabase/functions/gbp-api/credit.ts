// 口コミがどのURLから投稿されたかの「推定」（純粋な関数。Google は投稿元のURLを返さないため）
// ルール: 投稿時刻の前60分以内に開かれた（数える対象の・未使用の）URLが1つだけなら、そのURL。0か2つ以上なら分からない。
export const WINDOW_MS = 60 * 60e3;

export type CreditReview = { key: string; reviewedAt: string };
export type CreditClick = { id: number; linkId: string; clickedAt: string; usedKey: string | null; counted: boolean };
export type Credit = CreditReview & { status: "estimated" | "unknown"; linkId: string | null; clickId: number | null; reason: string | null };

// reviews は1つの看板の、まだ記録していない口コミ。firstLinkAt はその看板で最初にURLを作った時刻。
export function assignCredits(reviews: CreditReview[], clicks: CreditClick[], firstLinkAt: string): Credit[] {
  const since = Date.parse(firstLinkAt);
  const taken = new Set<number>();
  const out: Credit[] = [];
  const sorted = [...reviews].sort((a, b) => Date.parse(a.reviewedAt) - Date.parse(b.reviewedAt) || (a.key < b.key ? -1 : 1));
  for (const r of sorted) {
    const at = Date.parse(r.reviewedAt);
    if (!(at > since)) continue;
    // usedKey が自分自身のクリックは使える（途中で失敗してやり直しても同じ結果になる）
    const hit = clicks.filter((c) => {
      const t = Date.parse(c.clickedAt);
      return c.counted && !taken.has(c.id) && (c.usedKey === null || c.usedKey === r.key) && t <= at && t >= at - WINDOW_MS;
    });
    const links = new Set(hit.map((c) => c.linkId));
    if (links.size !== 1) {
      out.push({ ...r, status: "unknown", linkId: null, clickId: null, reason: links.size ? "候補が複数" : "URLからではない" });
      continue;
    }
    const best = hit.find((c) => c.usedKey === r.key) ?? hit.reduce((a, b) => Date.parse(b.clickedAt) > Date.parse(a.clickedAt) ? b : a);
    taken.add(best.id);
    out.push({ ...r, status: "estimated", linkId: best.linkId, clickId: best.id, reason: null });
  }
  return out;
}
