import { assignCredits, type CreditClick } from "./credit.ts";

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
const t = (hm: string) => `2027-01-10T${hm}:00+09:00`;
const click = (id: number, linkId: string, hm: string, over: Partial<CreditClick> = {}): CreditClick => ({ id, linkId, clickedAt: t(hm), usedKey: null, counted: true, ...over });
const rev = (key: string, hm: string) => ({ key, reviewedAt: t(hm) });
const brief = (x: ReturnType<typeof assignCredits>) => x.map((c) => [c.key, c.status, c.linkId, c.clickId, c.reason]);
const START = t("00:00");

Deno.test("候補が1つなら推定。同じ人の複数回は新しい方を使う", () => {
  eq(brief(assignCredits([rev("r", "12:00")], [click(1, "A", "11:10"), click(2, "A", "11:50")], START)), [["r", "estimated", "A", 2, null]]);
});
Deno.test("60分より前・投稿より後・数えないクリックは対象外", () => {
  const cs = [click(1, "A", "10:59"), click(2, "B", "12:01"), click(3, "C", "11:30", { counted: false })];
  eq(brief(assignCredits([rev("r", "12:00")], cs, START)), [["r", "unknown", null, null, "URLからではない"]]);
});
Deno.test("ちょうど60分前は対象", () => {
  eq(assignCredits([rev("r", "12:00")], [click(1, "A", "11:00")], START)[0].status, "estimated");
});
Deno.test("2つのURLがあれば、分からない", () => {
  eq(brief(assignCredits([rev("r", "12:00")], [click(1, "A", "11:30"), click(2, "B", "11:40")], START)), [["r", "unknown", null, null, "候補が複数"]]);
});
Deno.test("1回のクリックは1件の口コミにしか使わない。並び順が変わっても同じ結果", () => {
  const cs = [click(1, "A", "11:30")];
  const want = [["a", "estimated", "A", 1, null], ["b", "unknown", null, null, "URLからではない"]];
  eq(brief(assignCredits([rev("b", "11:50"), rev("a", "11:40")], cs, START)), want);
  eq(brief(assignCredits([rev("a", "11:40"), rev("b", "11:50")], cs, START)), want);
});
Deno.test("使い済みは使わない。自分が使ったものは、やり直しでも同じ結果", () => {
  const cs = [click(1, "A", "11:30", { usedKey: "a" })];
  eq(assignCredits([rev("b", "11:50")], cs, START)[0].status, "unknown");
  eq(brief(assignCredits([rev("a", "11:40")], cs, START)), [["a", "estimated", "A", 1, null]]);
});
Deno.test("最初のURLを作る前の口コミは、対象にしない", () => {
  eq(assignCredits([rev("r", "08:00")], [], t("09:00")), []);
});
