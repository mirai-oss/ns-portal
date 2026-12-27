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

export const DAYS: [string, string][] = [["mon", "月"], ["tue", "火"], ["wed", "水"], ["thu", "木"], ["fri", "金"], ["sat", "土"], ["sun", "日"], ["hol", "祝日"], ["prehol", "祝前日"]];
// 紹介文: 自動で直すスイッチ。お店のパソコンの SHOP_TEXT_WRITE とそろえる（1店で試してから auto にする）
const TEXT_HOW: Record<string, How> = { tabelog: "auto", retty: "later", gnavi: "later" };
// 紹介文の欄の、媒体での呼び名と字数（食べログは改行を数えない）
export const PR: Record<string, { pr_title: [string, number, number]; pr_body: [string, number, number] }> = {
  tabelog: { pr_title: ["PR文のタイトル", 5, 45], pr_body: ["PR文", 5, 200] },
  gnavi: { pr_title: ["トップの紹介文（上）", 1, 200], pr_body: ["トップの紹介文（下）", 1, 600] },
  retty: { pr_title: ["キャッチコピー", 1, 40], pr_body: ["PR文", 1, 1000] },
};
export const countOf = (v: string) => [...String(v).replace(/[\r\n]/g, "")].length;
export const MEDIA: Record<string, { name: string; fields: Record<string, How> }> = {
  tabelog: { name: "食べログ", fields: { name: "request", address: "request", tel: "request", hours: "auto", access: "auto", site_url: "auto", pr_title: TEXT_HOW.tabelog, pr_body: TEXT_HOW.tabelog } },
  hotpepper: { name: "ホットペッパー", fields: { name: "contact", name_before: "later", address: "contact", tel: "contact", hours: "later", access: "later", site_url: "later" } },
  gnavi: { name: "ぐるなび", fields: { name: "contact", name_before: "later", name_after: "later", address: "contact", tel: "contact", hours: "auto", access: "later", pr_title: TEXT_HOW.gnavi, pr_body: TEXT_HOW.gnavi } },
  retty: { name: "Retty", fields: { name: "request", address: "request", tel: "request", hours: "auto", pr_title: TEXT_HOW.retty, pr_body: TEXT_HOW.retty } },
};
export const LABEL: Record<string, string> = { name: "店名", name_before: "店名の上に出る言葉", name_after: "店名の下に出る言葉", address: "住所", tel: "電話番号", hours: "営業時間", access: "駅からの行き方", site_url: "ホームページ", pr_title: "紹介文の見出し", pr_body: "紹介文", coupons: "クーポン", reserve_note: "予約の注意事項", dress_code: "ドレスコードの欄", cancel_rule: "予約キャンセル規定" };
export const EMPTY_OWN: Own = { name: "", name_before: "", name_after: "", access: "", pr_title: "", pr_body: "" };

// 時間の帯を、曜日ごとの1行に直す。同じ時間の曜日はまとめる。24時を過ぎる閉店は 25:00 の形
export function hoursText(bands: Band[]): string {
  const rows = DAYS.map(([k, label]) => ({ label, t: bands.filter((b) => b.days.includes(k)).sort((a, b) => a.open.localeCompare(b.open))
    .map((b) => `${b.open}〜${b.close}${b.food ? `（料理L.O. ${b.food}${b.drink ? `・飲み物L.O. ${b.drink}` : ""}）` : b.drink ? `（飲み物L.O. ${b.drink}）` : ""}`).join("、") }));
  const out: { labels: string[]; t: string }[] = [];
  for (const r of rows) {
    if (!r.t) continue;
    const hit = out.find((o) => o.t === r.t);
    if (hit) hit.labels.push(r.label); else out.push({ labels: [r.label], t: r.t });
  }
  return out.map((o) => `${o.labels.join("・")} ${o.t}`).join("\n");
}
// 営業時間が同じか。登録のラストオーダーが空なら、そこは比べない。祝前日は、どちらかに書いていないか、月曜と同じなら比べない
export function hoursSame(want: Band[], now: Band[]): boolean {
  const on = (xs: Band[], d: string) => xs.filter((b) => b.days.includes(d)).sort((a, b) => a.open.localeCompare(b.open));
  const eq = (a: Band[], b: Band[]) => a.length === b.length && a.every((x, i) => x.open === b[i].open && x.close === b[i].close && (!x.food || x.food === b[i].food) && (!x.drink || x.drink === b[i].drink));
  return DAYS.every(([d]) => {
    if (d !== "prehol") return eq(on(want, d), on(now, d));
    const a = on(want, d), b = on(now, d);
    return !a.length || (b.length ? eq(a, b) : a.every((x) => on(want, "mon").some((y) => eq([x], [y])))); // 媒体に祝前日の行が無く、平日の時間のどれかと同じなら、違いにしない
  });
}
const HM = /^([01]\d|2\d):[0-5]\d$/;
export const okTime = (s: string) => HM.test(s) && Number(s.slice(0, 2)) <= 29;

// 書き方だけの違い（全角・空白・棒の種類・「丁目」）は、同じとみなす
export function flat(key: string, v: string): string {
  let s = String(v ?? "").normalize("NFKC").toLowerCase();
  if (key === "tel") return s.replace(/\D/g, "");
  if (key === "site_url") return s.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  s = s.replace(/\s+/g, "");
  if (key === "address") s = s.replace(/階/g, "f").replace(/[‐‑‒–—―−－ーｰ-]/g, "-").replace(/丁目|番地?|号(?!室)/g, "-").replace(/-+/g, "-").replace(/-(?=\D|$)/g, "");
  return s;
}

// Retty には、飲み物のラストオーダーの欄が無い
const hoursFor = (media: string, shop: Shop): Band[] => media === "retty" ? shop.hours.map((b) => ({ ...b, drink: "" })) : shop.hours;
export function wantOf(media: string, shop: Shop, own: Own): Record<string, string> {
  const all: Record<string, string> = {
    name: own.name || shop.official_name, name_before: own.name_before, name_after: own.name_after,
    address: [shop.address, shop.building].filter(Boolean).join(" "), tel: shop.tel,
    hours: hoursText(hoursFor(media, shop)), access: own.access || shop.access, site_url: shop.site_url,
    pr_title: own.pr_title ?? "", pr_body: own.pr_body ?? "",
  };
  return Object.fromEntries(Object.keys(MEDIA[media].fields).map((k) => [k, all[k]]));
}
// now = 媒体から読んだ内容（読んでいなければ null）。登録が空の項目は比べない（空で上書きしないため）
export function compare(media: string, shop: Shop, own: Own, now: Record<string, unknown> | null): Item[] {
  const want = wantOf(media, shop, own);
  return Object.entries(MEDIA[media].fields).map(([key, how]) => {
    const has = !!now && Object.hasOwn(now, key);
    const raw = has ? now![key] : null, cur = !has ? null : key === "hours" && Array.isArray(raw) ? hoursText(raw as Band[]) : String(raw ?? "");
    const state = !want[key] ? "unset" : cur === null ? "unread" : (key === "hours" && Array.isArray(raw) ? hoursSame(hoursFor(media, shop), raw as Band[]) : flat(key, want[key]) === flat(key, cur)) ? "same" : "diff";
    return { key, label: PR[media]?.[key as "pr_title"]?.[0] ?? LABEL[key], how, want: want[key], now: cur, state } as Item;
  });
}
// 飾りを付けるときも、正式な店名はくずさない（2026-12-15 社長の決定）。くずれていたら知らせるだけで、保存はできる
export function nameNote(shop: Shop, own: Own): string {
  if (!own.name || !shop.official_name) return "";
  return flat("name", own.name).includes(flat("name", shop.official_name)) ? "" : `正式な店名「${shop.official_name}」が、そのままの形で入っていません`;
}
// 自分たちで直せない欄が違うときの、担当営業への依頼文
export function letterOf(media: string, shop: Shop, items: Item[]): string {
  const xs = items.filter((i) => i.how === "contact" && i.state === "diff");
  if (!xs.length) return "";
  return [`${MEDIA[media].name} ご担当者様`, "", "いつもお世話になっております。", `「${shop.official_name}」の掲載内容について、次のとおり変更をお願いいたします。`, "",
    ...xs.flatMap((i) => [`■ ${i.label}`, `今の掲載：${i.now || "（なし）"}`, `変更後：${i.want}`, ""]), "お手数をおかけしますが、よろしくお願いいたします。"].join("\n");
}

// 媒体に入れる中身。自動で直せて、登録と違う項目だけ。expected は「媒体が今この内容なら直してよい」（違っていたら、お店のパソコンは何もしない）
export function pushOf(media: string, shop: Shop, own: Own, now: Record<string, unknown> | null) {
  const keys = compare(media, shop, own, now).filter((i) => i.how === "auto" && i.state === "diff").map((i) => i.key);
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
