// deno-lint-ignore-file no-explicit-any
// 店舗情報: 共通の情報から「媒体に出したい内容」を作り、今出ている内容と比べる（2026-12-26）。どこにも書き込まない。
// how: auto=保存すると、お店のパソコンが自動で直す欄／later=自分たちで直せるが、自動はまだの欄／request=媒体の画面から変更依頼を送る欄／contact=担当営業に頼む欄（2026-12-26 に各媒体の画面で確認）
export type Band = { days: string[]; open: string; close: string; food: string; drink: string; name: string };
export type Shop = {
  official_name: string; kana: string; postal_code: string; address: string; building: string; tel: string;
  access: string; hours: Band[]; holiday: string; hours_note: string; site_url: string;
};
export type Own = { name: string; name_before: string; name_after: string; access: string; pr_title: string; pr_body: string };
export type How = "auto" | "later" | "request" | "contact";
export type Item = { key: string; label: string; how: How; want: string; now: string | null; state: "same" | "diff" | "unset" | "unread" };

// 欄の一覧と比べ方は、画面と同じファイル
import * as F from "../../../shop-fields.js";
export const DAYS = F.DAYS as [string, string][];
export const PR = F.PR as unknown as Record<string, { pr_title: [string, number, number]; pr_body: [string, number, number] }>;
export const MEDIA = F.MEDIA as unknown as Record<string, { name: string; fields: Record<string, How> }>;
export const LABEL = F.LABEL as Record<string, string>;
export const countOf: (v: string) => number = F.countOf;
export const hoursText: (bands: Band[]) => string = F.hoursText;
export const hoursSame: (want: Band[], now: Band[]) => boolean = F.hoursSame;
export const flat: (key: string, v: string) => string = F.flat;
export const wantOf = F.wantOf as (media: string, shop: Shop, own: Own) => Record<string, string>;
export const compare = F.compare as (media: string, shop: Shop, own: Own, now: Record<string, unknown> | null) => Item[];
export const nameNote: (shop: Shop, own: Own) => string = F.nameNote;
export const letterOf: (media: string, shop: Shop, items: Item[]) => string = F.letterOf;
const hoursFor: (media: string, shop: Shop) => Band[] = F.hoursFor;
export const EMPTY_OWN: Own = { name: "", name_before: "", name_after: "", access: "", pr_title: "", pr_body: "" };
const HM = /^([01]\d|2\d):[0-5]\d$/;
export const okTime = (s: string) => HM.test(s) && Number(s.slice(0, 2)) <= 29;

// 媒体に入れる中身。自動で直せて、登録と違う項目だけ（only があれば、その中だけ）。expected は「媒体が今この内容なら直してよい」（違っていたら、お店のパソコンは何もしない）
export function pushOf(media: string, shop: Shop, own: Own, now: Record<string, unknown> | null, only?: string[]) {
  const keys = compare(media, shop, own, now).filter((i) => i.how === "auto" && i.state === "diff" && (!only || only.includes(i.key))).map((i) => i.key);
  if (!now || !keys.length) return null;
  const want = wantOf(media, shop, own);
  return { changes: Object.fromEntries(keys.map((k) => [k, k === "hours" ? hoursFor(media, shop) : want[k]])), expected: Object.fromEntries(keys.map((k) => [k, [now[k]]])) };
}
const KIND: Record<string, string> = {
  changed: "媒体の方で、先に内容が変わっていました。今の内容を見て、よければもう一度入れてください",
  auth_expired: "ログインできませんでした。社内情報管理の ID・パスワードを確かめてください",
  human_check: "媒体の画面で、人の確認が必要です",
  unknown: "入ったかどうかを確かめられませんでした。媒体の画面を見てください",
  timeout: "媒体の画面が開ききりませんでした。もう一度入れてください",
};
// いちばん新しい「直す仕事」の様子
export function jobView(j: any) {
  if (!j) return null;
  const labels = Object.keys(j.changes ?? {}).map((k) => LABEL[k] ?? k), off = j.status === "done" && j.result?.verified === false;
  return { state: off ? "failed" : j.status as string, keys: Object.keys(j.changes ?? {}), labels, at: j.finished_at ?? j.started_at ?? j.created_at,
    message: off ? "入れましたが、一部が登録した内容と同じになりませんでした。下の違いを確かめてください" : j.status === "failed" ? KIND[j.error_kind] ?? String(j.error ?? "うまくいきませんでした") : "" };
}

// ---- クーポンと、古くなりそうな文の印 ----
export type Coupon = { id: string; no: string; content: string; terms: string; when: string; note: string; until: string; renew: boolean; shown: boolean; expired: boolean };
// 「2026年11月9日～2026年11月30日まで」「2026-12-31」→ 終わりの日
export function untilDay(v: string): string {
  const all = [...String(v ?? "").normalize("NFKC").matchAll(/(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})/g)], m = all.at(-1);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
}
// 年末にだけ合う言葉（年が明けたら直す文）
export const yearEnd = (v: string) => /忘年会|年末|12月|(?<!\d)12\/\d/.test(String(v ?? "").normalize("NFKC"));
export function couponNotes(c: Coupon, today: string): string[] {
  const out: string[] = [], end = untilDay(c.until), left = end ? (Date.parse(end) - Date.parse(today)) / 864e5 : null;
  if (c.expired || (left !== null && left < 0)) out.push("期限切れ");
  else if (left !== null && left <= 40 && !c.renew) out.push("もうすぐ期限");
  if (!c.shown) out.push("お客様には出ていません");
  if (yearEnd([c.content, c.terms, c.when, c.note].join(" "))) out.push("年末の言葉あり");
  return out;
}
// 直せる欄と字数（食べログの画面の上限）。直せるのは、書いてある媒体だけ
export const COUPON_EDIT: Record<string, Record<string, [string, number]>> = { tabelog: { content: ["クーポンの内容", 80], terms: ["使える条件", 120], when: ["見せるとき", 80], note: ["備考", 80] } };
type Fix = { id: string; set: Record<string, string> };
const fixesOf = (j: any, id: string): Record<string, string> => ((Array.isArray(j?.changes?.coupons) ? j.changes.coupons : []) as Fix[]).find((x) => String(x.id) === id)?.set ?? {};
// open = 待っている・入れている仕事（古い順）。直した内容をすぐ見せて、入り終わるまで busy の印を付ける
export const couponView = (now: any, today: string, open: any[] = []) => Array.isArray(now?.coupons) ? (now.coupons as Coupon[]).map((c) => {
  const set = Object.assign({}, ...open.map((j) => fixesOf(j, String(c.id)))), x = { ...c, ...set };
  return { ...x, notes: couponNotes(x, today), busy: Object.keys(set).length > 0 };
}) : null;
// 画面に書いた4つの欄 → 直す頼み方。変わった欄だけ。seen = 画面に出している内容、raw = 媒体から読んだ内容
export function couponPush(media: string, raw: Coupon, seen: Coupon, set: any): { changes: any; expected: any } | string | null {
  const fields = COUPON_EDIT[media], out: Record<string, string> = {};
  for (const [k, [label, max]] of Object.entries(fields)) {
    if (typeof set?.[k] !== "string") continue;
    const v = set[k].trim();
    if (/[\r\n]/.test(v)) return `${label}は、改行を入れられません`;
    if ([...v].length > max) return `${label}は${max}字までです（今 ${[...v].length}字）`;
    if (k === "content" && !v) return `${label}を入れてください`;
    if (v !== String((seen as any)[k] ?? "")) out[k] = v;
  }
  if (!Object.keys(out).length) return null;
  return { changes: { coupons: [{ id: String(raw.id), set: out }] }, expected: { coupons: [[{ id: String(raw.id), set: Object.fromEntries(Object.keys(out).map((k) => [k, String((raw as any)[k] ?? "")])) }]] } };
}
// 日付が来たら変わる物を、画面に出す文に
export const planView = (rows: any[], now: any) => rows.map((p) => ({ on: p.run_on, note: p.note ?? "",
  lines: Object.entries(p.changes ?? {}).flatMap(([k, v]: [string, any]): { key: string; label: string; to: string }[] => k === "coupons" ? (Array.isArray(v) ? v : []).flatMap((c: any) => Object.entries(c.set ?? {}).map(([f, x]) =>
    ({ key: `coupon.${c.id}.${f}`, label: `クーポン「${(now?.coupons ?? []).find((y: any) => String(y.id) === String(c.id))?.content ?? c.id}」の${({ content: "内容", terms: "条件", when: "見せるとき", note: "備考" } as Record<string, string>)[f] ?? f}`, to: String(x) }))) : [{ key: k, label: LABEL[k] ?? k, to: k === "hours" ? hoursText(v) : String(v) }]) }));
