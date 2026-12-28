/* 店舗情報の、媒体の編集画面の欄と、比べ方（2026-12-28）。画面（shopinfo.html）と、サーバー（shop-api/media.ts）の両方が、このファイルを使う。
   how: auto=保存すると、お店のパソコンが自動で直す欄／later=自分たちで直せるが、自動はまだの欄／request=媒体の画面から変更依頼を送る欄／contact=担当営業に頼む欄（2026-12-26 に各媒体の画面で確認）
   時間の形: { days:["mon"…], open:"16:00", close:"25:00", food, drink, name } */
export const DAYS = [["mon", "月"], ["tue", "火"], ["wed", "水"], ["thu", "木"], ["fri", "金"], ["sat", "土"], ["sun", "日"], ["hol", "祝日"], ["prehol", "祝前日"]];
// 紹介文: 自動で直すスイッチ。お店のパソコンの SHOP_TEXT_WRITE とそろえる（1店で試してから auto にする）
const TEXT_HOW = { tabelog: "auto", retty: "auto", gnavi: "auto" };
// 紹介文の欄の、媒体での呼び名と字数（食べログは改行を数えない）
export const PR = {
  tabelog: { pr_title: ["PR文のタイトル", 5, 45], pr_body: ["PR文", 5, 200] },
  gnavi: { pr_title: ["トップの紹介文（上）", 1, 200], pr_body: ["トップの紹介文（下）", 1, 600] },
  retty: { pr_title: ["キャッチコピー", 1, 40], pr_body: ["PR文", 1, 1000] },
};
export const countOf = (v) => [...String(v ?? "").replace(/[\r\n]/g, "")].length;
/* rows = 媒体の編集画面と同じ並び。s=画面の名前、k=中身のある欄、rest=管理システムではまだ扱わない欄（今の設定のまま変えない）、see=見るだけの欄 */
export const MEDIA = {
  tabelog: { name: "食べログ", fields: { name: "request", address: "request", tel: "request", hours: "auto", access: "auto", site_url: "auto", pr_title: TEXT_HOW.tabelog, pr_body: TEXT_HOW.tabelog }, rows: [
    { s: "店舗情報の編集" }, { rest: "ショルダーネーム" }, { k: "access", label: "交通手段", req: 1 }, { k: "hours", label: "営業時間・定休日", req: 1 },
    { rest: "予約・予算・支払い方法・領収書" }, { rest: "個室・席数・貸切・駐車場・禁煙と喫煙" }, { rest: "料理・ドリンク・サービス料・空間と設備・お子様連れ" }, { k: "site_url", label: "ホームページ" },
    { rest: "公式アカウント・備考" }, { see: "dress_code", label: "ドレスコード" }, { see: "reserve_note", label: "予約時の注意事項" },
    { s: "PR文" }, { k: "pr_title", label: "PR文のタイトル" }, { k: "pr_body", label: "PR文" },
    { s: "変更依頼を送る欄" }, { k: "name", label: "店名・支店名", req: 1 }, { rest: "フリガナ" }, { k: "tel", label: "電話番号", req: 1 }, { k: "address", label: "住所・ビル名・階数", req: 1 }] },
  hotpepper: { name: "ホットペッパー", fields: { name: "contact", name_before: "later", address: "contact", tel: "contact", hours: "later", access: "later", site_url: "later" }, rows: [
    { s: "トップ情報" }, { k: "name_before", label: "掲載店名冠" }, { k: "access", label: "アクセス交通" }, { rest: "写真・お店の雰囲気・おすすめ" },
    { s: "定休日・営業時間" }, { rest: "定休日" }, { k: "hours", label: "営業時間", req: 1 }, { rest: "定休日の補足・営業時間の補足" },
    { s: "基本情報" }, { rest: "道案内" }, { k: "site_url", label: "お店URL" },
    { s: "担当営業に頼む欄" }, { k: "name", label: "店名" }, { k: "tel", label: "電話番号" }, { k: "address", label: "住所" }] },
  gnavi: { name: "ぐるなび", fields: { name: "contact", name_before: "later", name_after: "later", address: "contact", tel: "contact", hours: "auto", access: "later", pr_title: TEXT_HOW.gnavi, pr_body: TEXT_HOW.gnavi }, rows: [
    { s: "店舗トップページ" }, { k: "pr_title", label: "PR文（上）" }, { k: "pr_body", label: "PR文（下）" },
    { s: "基本情報" }, { k: "name_before", label: "店名修飾語（店名の上）" }, { k: "name_after", label: "店名修飾語（店名の下）" }, { k: "hours", label: "営業時間" }, { rest: "定休日" }, { see: "cancel_rule", label: "予約キャンセル規定" }, { rest: "その他の基本情報・席と設備・サービス" },
    { s: "地図・行き方" }, { k: "access", label: "行き方" },
    { s: "担当営業に頼む欄" }, { k: "name", label: "店名" }, { k: "tel", label: "電話番号" }, { k: "address", label: "住所" }] },
  retty: { name: "Retty", fields: { name: "request", address: "request", tel: "request", hours: "auto", pr_title: TEXT_HOW.retty, pr_body: TEXT_HOW.retty }, rows: [
    { s: "店舗トップページ編集" }, { rest: "メイン写真" }, { k: "pr_title", label: "キャッチコピー" }, { k: "pr_body", label: "PR文" },
    { s: "定休日・営業時間・予算の修正" }, { rest: "定休日" }, { k: "hours", label: "営業時間" }, { rest: "営業時間の補足・予算" },
    { s: "カード・公式サイト・設備の修正" }, { rest: "お店のHP・SNS・カード・駐車場など" },
    { s: "変更依頼を送る欄" }, { k: "name", label: "店名", req: 1 }, { k: "tel", label: "電話番号" }, { k: "address", label: "住所" }] },
};
export const LABEL = { name: "店名", name_before: "店名の上に出る言葉", name_after: "店名の下に出る言葉", address: "住所", tel: "電話番号", hours: "営業時間", access: "駅からの行き方", site_url: "ホームページ", pr_title: "紹介文の見出し", pr_body: "紹介文", coupons: "クーポン", reserve_note: "予約の注意事項", dress_code: "ドレスコードの欄", cancel_rule: "予約キャンセル規定" };
export const OWN_KEYS = ["name", "name_before", "name_after", "access", "pr_title", "pr_body"]; // 媒体ごとに変えられる欄。ほかの欄は、全部の媒体で同じ

const on = (xs, d) => xs.filter((b) => b.days.includes(d)).sort((a, b) => a.open.localeCompare(b.open));
export const dayText = (bands, d) => on(bands, d).map((b) => `${b.open}〜${b.close}${b.food ? `（料理L.O. ${b.food}${b.drink ? `・飲み物L.O. ${b.drink}` : ""}）` : b.drink ? `（飲み物L.O. ${b.drink}）` : ""}`).join("、");
// 時間の帯を、曜日ごとの1行に直す。同じ時間の曜日はまとめる。24時を過ぎる閉店は 25:00 の形
export function hoursText(bands) {
  const out = [];
  for (const [k, label] of DAYS) {
    const t = dayText(bands, k);
    if (!t) continue;
    const hit = out.find((o) => o.t === t);
    if (hit) hit.labels.push(label); else out.push({ labels: [label], t });
  }
  return out.map((o) => `${o.labels.join("・")} ${o.t}`).join("\n");
}
// 時間が違う曜日。登録のラストオーダーが空なら、そこは比べない。祝前日は、どちらかに書いていないか、月曜と同じなら比べない
const eq = (a, b) => a.length === b.length && a.every((x, i) => x.open === b[i].open && x.close === b[i].close && (!x.food || x.food === b[i].food) && (!x.drink || x.drink === b[i].drink));
export const hoursDiff = (want, now) => DAYS.map(([d]) => d).filter((d) => {
  if (d !== "prehol") return !eq(on(want, d), on(now, d));
  const a = on(want, d), b = on(now, d);
  return !(!a.length || (b.length ? eq(a, b) : a.every((x) => on(want, "mon").some((y) => eq([x], [y]))))); // 媒体に祝前日の行が無く、平日の時間のどれかと同じなら、違いにしない
});
export const hoursSame = (want, now) => !hoursDiff(want, now).length;
// 自動では入れられない営業時間の直し方（お店のパソコンの lib/media/shop.js と同じ決まり）。空なら入れられる
export function hoursStop(media, want, now) {
  const ds = hoursDiff(want, now);
  if (DAYS.some(([d]) => d !== "prehol" && !on(want, d).length && on(now, d).length)) return "お休みの曜日を増やす直しは、まだ自動で入れられません。媒体の画面で直してください";
  if (media === "gnavi" && ds.some((d) => on(want, d).length !== on(now, d).length)) return "時間帯の数が変わる直しは、ぐるなびにはまだ自動で入れられません。ぐるなびの画面で直してください";
  if (media === "retty" && ds.some((d) => on(want, d).length > 3)) return "Retty は、1日に3つの時間帯までです";
  return "";
}

// 書き方だけの違い（全角・空白・棒の種類・「丁目」）は、同じとみなす
export function flat(key, v) {
  let s = String(v ?? "").normalize("NFKC").toLowerCase();
  if (key === "tel") return s.replace(/\D/g, "");
  if (key === "site_url") return s.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  s = s.replace(/\s+/g, "");
  if (key === "address") s = s.replace(/階/g, "f").replace(/[‐‑‒–—―−－ーｰ-]/g, "-").replace(/丁目|番地?|号(?!室)/g, "-").replace(/-+/g, "-").replace(/-(?=\D|$)/g, "");
  return s;
}
// Retty には、飲み物のラストオーダーの欄が無い
export const hoursFor = (media, shop) => media === "retty" ? shop.hours.map((b) => ({ ...b, drink: "" })) : shop.hours;
export function wantOf(media, shop, own) {
  const all = {
    name: own.name || shop.official_name, name_before: own.name_before, name_after: own.name_after,
    address: [shop.address, shop.building].filter(Boolean).join(" "), tel: shop.tel,
    hours: hoursText(hoursFor(media, shop)), access: own.access || shop.access, site_url: shop.site_url,
    pr_title: own.pr_title ?? "", pr_body: own.pr_body ?? "",
  };
  return Object.fromEntries(Object.keys(MEDIA[media].fields).map((k) => [k, all[k]]));
}
// now = 媒体から読んだ内容（読んでいなければ null）。登録が空の項目は比べない（空で上書きしないため）
export function compare(media, shop, own, now) {
  const want = wantOf(media, shop, own);
  return Object.entries(MEDIA[media].fields).map(([key, how]) => {
    const has = !!now && Object.hasOwn(now, key);
    const raw = has ? now[key] : null, cur = !has ? null : key === "hours" && Array.isArray(raw) ? hoursText(raw) : String(raw ?? "");
    const state = !want[key] ? "unset" : cur === null ? "unread" : (key === "hours" && Array.isArray(raw) ? hoursSame(hoursFor(media, shop), raw) : flat(key, want[key]) === flat(key, cur)) ? "same" : "diff";
    return { key, label: PR[media]?.[key]?.[0] ?? LABEL[key], how, want: want[key], now: cur, state };
  });
}
// 飾りを付けるときも、正式な店名はくずさない（2026-12-15 社長の決定）。くずれていたら知らせるだけで、保存はできる
export function nameNote(shop, own) {
  if (!own.name || !shop.official_name) return "";
  return flat("name", own.name).includes(flat("name", shop.official_name)) ? "" : `正式な店名「${shop.official_name}」が、そのままの形で入っていません`;
}
// 自分たちで直せない欄が違うときの、担当営業への依頼文
export function letterOf(media, shop, items) {
  const xs = items.filter((i) => i.how === "contact" && i.state === "diff");
  if (!xs.length) return "";
  return [`${MEDIA[media].name} ご担当者様`, "", "いつもお世話になっております。", `「${shop.official_name}」の掲載内容について、次のとおり変更をお願いいたします。`, "",
    ...xs.flatMap((i) => [`■ ${i.label}`, `今の掲載：${i.now || "（なし）"}`, `変更後：${i.want}`, ""]), "お手数をおかけしますが、よろしくお願いいたします。"].join("\n");
}
