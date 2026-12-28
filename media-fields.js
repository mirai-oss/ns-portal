/* 媒体の編集画面の、欄の一覧（2026-12-28）。画面（coupons.html）と、サーバー（shop-api）の両方が、このファイルを使う。
   媒体の画面が変わったら、ここと、お店のパソコンの lib/media/coupon-form.js（欄の控え）を直す。
   欄: k=名前（coupon-form.js の f と同じ） label=媒体の画面の見出し max=字数 opts=選べる物 date=日付 list=見るだけ g=ひとまとまりで扱う欄
       from=統一の内容 u からの作り方（無い欄は、媒体だけの欄。今の設定のまま）
   台帳の1行: { u, media: { 媒体: { no=媒体のクーポン番号, own=その媒体だけの内容, vals=入れたい内容, base=最後に合っていた内容 } } } */
export const len = (v) => [...String(v ?? "").replace(/\n/g, "")].length;
export const lenHalf = (v) => Math.ceil([...String(v ?? "").replace(/\n/g, "")].reduce((n, c) => n + (/[\x20-\x7e\uff61-\uff9f]/.test(c) ? .5 : 1), 0)); // ぐるなびは、半角を0.5字と数える
export const flat = (v) => String(v ?? "").normalize("NFKC").replace(/\s+/g, ""); // 空白と全角・半角の違いは、同じと見る
export const TIME = { both: "ランチ&ディナー", dinner: "ディナー", lunch: "ランチ" };
const today = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
const SHOW = { k: "show", opts: ["表示", "非表示"], only: 1 };
export const lines = (u) => [...u.terms, u.present, u.note].map((x) => String(x ?? "").trim()).filter(Boolean);

export const COUPON = {
  tabelog: { name: "食べログ", cnt: len, fields: [
    { ...SHOW, label: "表示設定" },
    { k: "host", label: "特典種別", opts: ["通常", "幹事専用特典"], only: 1 },
    { k: "content", label: "クーポン内容", req: 1, max: 80, from: (u) => u.title },
    { k: "terms", label: "利用条件", req: 1, max: 120, from: (u) => u.terms.map((x) => x.trim()).filter(Boolean).join(u.sep || "/") },
    { k: "when", label: "提示条件", max: 80, from: (u) => u.present },
    { k: "seat", label: "席のみ予約利用可否", opts: ["利用可", "利用不可"], from: (u) => u.seat ? "利用可" : "利用不可" },
    { k: "note", label: "備考", max: 80, from: (u) => u.note },
    { k: "until", label: "有効期限", req: 1, date: 1, auto: (v) => v.renew === "する", from: (u) => u.until },
    { k: "visit", label: "ネット予約のとき", opts: ["来店日も期限まで", "来店日が期限のあとでもよい"], only: 1 },
    { k: "renew", label: "自動更新", opts: ["する", "しない"], from: (u) => u.renew ? "する" : "しない", hint: "「する」なら、期限が1か月ずつ延びます" },
    { k: "courses", label: "このクーポンが使えるコース", list: 1 }],
    check: (u, own, v, ch) => ch.length && v.renew === "しない" && v.until < today() ? `期限（${v.until}）が過ぎています。食べログは、過ぎた期限のままでは保存できません。統一の画面の「期限」を「この日まで」にして、先の日付を入れてください。` : "" },
  gnavi: { name: "ぐるなび", cnt: lenHalf, fields: [
    { ...SHOW, label: "PC・モバイルへの表示" },
    { k: "kind", label: "クーポンの種類", opts: ["通常クーポン", "ランチクーポン"], from: (u) => u.time === "lunch" ? "ランチクーポン" : "通常クーポン" },
    { k: "time", label: "利用可能な時間帯", opts: Object.values(TIME), from: (u) => TIME[u.time] },
    { k: "content", label: "クーポン内容", req: 1, max: 45, from: (u) => u.title },
    ...[0, 1, 2, 3, 4].map((i) => ({ k: "c" + (i + 1), g: "cond", label: `利用条件 ${i + 1}）`, max: 25, from: (u) => lines(u)[i] || "" })),
    { k: "renew", label: "クーポン有効期限", opts: ["自動更新", "期間指定", "表示しない"], from: (u) => u.renew ? "自動更新" : "期間指定", hint: "「自動更新」なら、翌月の末日へ延びます" },
    { k: "start", label: "開始日", date: 1, only: 1, hide: (v) => v.renew !== "期間指定" },
    { k: "until", label: "終了日", date: 1, auto: (v) => v.renew !== "期間指定", hide: (v) => v.renew !== "期間指定", from: (u) => u.until },
    { k: "courses", label: "コース設定", list: 1 }],
    check: (u, own, v, ch) => ch.some((k) => /^c\d$/.test(k)) && lines(u).length > 5 && !["c1", "c2", "c3", "c4", "c5"].some((k) => own[k] !== undefined) ? `条件が${lines(u).length}つあります。ぐるなびは5つまでなので、6つ目からは入りません。短くまとめてください。` : "" },
};
const fieldsOf = (m) => COUPON[m].fields.filter((f) => !f.list);
export const emptyU = () => ({ title: "", terms: [], present: "", note: "", time: "both", seat: true, renew: true, until: "", sep: "/" });

/* 入れたい内容。own（媒体だけの内容）→ 統一の内容 → 今の媒体の内容 の順 */
export function valsOf(row, m, now) {
  const x = row.media[m] || {}, own = x.own || {}, o = {};
  for (const f of fieldsOf(m)) {
    const mine = f.g ? fieldsOf(m).some((q) => q.g === f.g && own[q.k] !== undefined) : own[f.k] !== undefined;
    o[f.k] = String(mine ? own[f.k] ?? x.vals?.[f.k] ?? now?.[f.k] ?? "" : f.from ? f.from(row.u) ?? "" : now?.[f.k] ?? "");
  }
  for (const f of fieldsOf(m)) if (f.auto?.(o) && now?.[f.k] !== undefined) o[f.k] = now[f.k]; // 自動で延びる期限は、媒体にまかせる
  return o;
}
/* 媒体の1つ分: 入れたい内容 v・今と違う欄 ch・直さないと入らない欄 ng・その媒体だけの内容になっている欄 own */
export function look(row, m, now) {
  const d = COUPON[m], v = valsOf(row, m, now), own = row.media[m]?.own || {}, ch = [], ng = [], mine = [];
  for (const f of fieldsOf(m)) {
    if (f.from && valsOf({ ...row, media: { ...row.media, [m]: { ...row.media[m], own: Object.fromEntries(Object.entries(own).filter(([k]) => k !== f.k && !(f.g && fieldsOf(m).find((q) => q.k === k)?.g === f.g))) } } }, m, now)[f.k] !== v[f.k]) mine.push(f.k);
    if (f.hide?.(v)) continue;
    if (now && flat(now[f.k]) !== flat(v[f.k])) ch.push(f.k);
    if ((f.max && d.cnt(v[f.k]) > f.max) || (f.req && !v[f.k].trim())) ng.push(f.k);
  }
  return { v, ch, ng, own: mine, warn: d.check ? d.check(row.u, own, v, ch) : "" };
}

/* 媒体のクーポンから、統一の内容を起こす。食べログがあれば食べログの文、無ければぐるなびの文 */
const splitTerms = (v) => String(v ?? "").split(/(?<!\d)[\/／]|[\/／](?!\d)/).map((x) => x.trim()).filter(Boolean);
export function guessU(f) { // f = { tabelog: {...}, gnavi: {...} }（結びついた媒体の、今の内容）
  const u = emptyU(), t = f.tabelog, g = f.gnavi;
  if (g) { u.title = g.content; u.terms = [g.c1, g.c2, g.c3, g.c4, g.c5].filter(Boolean); u.time = Object.keys(TIME).find((k) => TIME[k] === g.time) || "both"; u.renew = g.renew !== "期間指定"; u.until = g.until || ""; }
  if (t) Object.assign(u, { title: t.content, terms: splitTerms(t.terms), sep: /／/.test(t.terms) && !/\//.test(t.terms) ? "／" : "/", present: t.when, note: t.note, seat: t.seat === "利用可", renew: t.renew === "する", until: t.until });
  return u;
}
/* 結んだばかりの媒体: 今の内容が変わらないように、統一の内容と違う欄を「その媒体だけの内容」にする */
export function linkOwn(u, m, no, now) {
  const x = { no: String(no), own: {}, vals: { ...now }, base: { ...now } }, fs = fieldsOf(m);
  let v; // 2回目は、自動更新か期間指定かが決まったあとの、期限の日付のため
  for (let n = 0; n < 2; n++) for (const f of (v = valsOf({ u, media: { [m]: x } }, m, now), fs)) if (f.from && now[f.k] !== undefined && v[f.k] !== now[f.k]) for (const q of f.g ? fs.filter((y) => y.g === f.g) : [f]) x.own[q.k] = String(now[q.k] ?? "");
  return x;
}
/* 食べログとぐるなびの、同じクーポンの組み合わせを当てる。似ている順に結び、似ていなければ別々にする */
const core = (v) => flat(v).replace(/^[▼◆]/, "").replace(/^(【[^】]*(其の|の型)[^】]*】|《[^》]*》)/, "").replace(/[!！♪◎]/g, "");
const topic = (v) => { const s = flat(v); return /プレート|記念日|誕生日/.test(s) ? "plate" : /幹事|名様.*無料/.test(s) ? "host" : /会計.*OFF|15%OFF/i.test(s) ? "off" : /シルバー/.test(s) ? "silver" : /グレード|ランクアップ|レベルアップ/.test(s) ? "up" : /全飲み放題コース/.test(s) ? "allcourse" : /(120分|2時間|2H).*飲み放題|飲み放題.*(120分|2時間|2H)/i.test(s) ? "nomi" : ""; };
export function alike(a, b) {
  const g = (s) => { const x = core(s), o = new Set(); for (let i = 0; i < x.length - 1; i++) o.add(x.slice(i, i + 2)); return o; }, A = g(a), B = g(b), n = [...A].filter((x) => B.has(x)).length;
  return (A.size + B.size ? 2 * n / (A.size + B.size) : 0) + (topic(a) && topic(a) === topic(b) ? 1 : 0);
}
export function pairUp(ts, gs) {
  const all = ts.flatMap((t) => gs.map((g) => ({ t, g, s: alike(t.f.content, g.f.content) }))).filter((x) => x.s >= .6).sort((a, b) => b.s - a.s), T = new Set(), G = new Set(), out = [];
  for (const x of all) if (!T.has(x.t) && !G.has(x.g)) { T.add(x.t); G.add(x.g); out.push(x); }
  return [...ts.map((t) => ({ tabelog: t, gnavi: out.find((x) => x.t === t)?.g })), ...gs.filter((g) => !G.has(g)).map((g) => ({ gnavi: g }))];
}
