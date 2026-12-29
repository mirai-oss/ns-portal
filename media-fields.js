/* 媒体の編集画面の、欄の一覧（2026-12-28）。画面（coupons.html）と、サーバー（shop-api）の両方が、このファイルを使う。
   媒体の画面が変わったら、ここと、お店のパソコンの lib/media/coupon-form.js（欄の控え）を直す。
   欄: k=名前（coupon-form.js の f と同じ） label=媒体の画面の見出し max=字数 opts=選べる物 date=日付 list=見るだけ pick=使えるコース（下の「使えるコース」） g=ひとまとまりで扱う欄
       from=統一の内容 u からの作り方（無い欄は、媒体だけの欄。今の設定のまま） def=新しく作るときの初めの値 fix=最後の整え方 fresh=今と同じでも入れるとき
   most=登録できる枚数 seen=お客様に見せられる枚数
   台帳の1行: { u, media: { 媒体: { no=媒体のクーポン番号（'' = まだその媒体に出していない）, own=その媒体だけの内容, vals=入れたい内容, base=最後に合っていた内容 } } } */
export const len = (v) => [...String(v ?? "").replace(/\n/g, "")].length;
export const lenHalf = (v) => Math.ceil([...String(v ?? "").replace(/\n/g, "")].reduce((n, c) => n + (/[\x20-\x7e\uff61-\uff9f]/.test(c) ? .5 : 1), 0)); // ぐるなびは、半角を0.5字と数える
export const flat = (v) => String(v ?? "").normalize("NFKC").replace(/\s+/g, ""); // 空白と全角・半角の違いは、同じと見る
export const TIME = { both: "ランチ&ディナー", dinner: "ディナー", lunch: "ランチ" };
const today = (n = 0) => new Date(Date.now() + 9 * 36e5 + n * 864e5).toISOString().slice(0, 10);
const period = (v) => v.renew === "期間指定", fresh = (now) => !period(now); // ぐるなびの期限。fresh = 期間指定に変えるときは、日付がたまたま同じでも、開始日と終了日を必ず入れる
const SHOW = { k: "show", opts: ["表示", "非表示"], only: 1, def: "表示" };
/* Retty: 条件は1つの欄（150字）。使える条件と見せるときを合わせて入りきらなければ、見せるときを「注意事項」に回す */
const rTerms = (u) => u.terms.map((x) => x.trim()).filter(Boolean).join(u.sep || "/"), rBoth = (u) => [rTerms(u), u.present].filter(Boolean).join("/"), rFits = (u) => rBoth(u).length <= 150, walk = (v) => v.type === "来店時提示クーポン";
export const lines = (u) => [...u.terms, u.present, u.note].map((x) => String(x ?? "").trim()).filter(Boolean);

export const COUPON = {
  tabelog: { name: "食べログ", cnt: len, most: 10, fields: [
    { ...SHOW, label: "表示設定" },
    { k: "host", label: "特典種別", opts: ["通常", "幹事専用特典"], only: 1, def: "通常" },
    { k: "content", label: "クーポン内容", req: 1, max: 80, from: (u) => u.title },
    { k: "terms", label: "利用条件", req: 1, max: 120, from: (u) => u.terms.map((x) => x.trim()).filter(Boolean).join(u.sep || "/") },
    { k: "when", label: "提示条件", max: 80, from: (u) => u.present },
    { k: "seat", label: "席のみ予約利用可否", opts: ["利用可", "利用不可"], from: (u) => u.seat ? "利用可" : "利用不可" },
    { k: "note", label: "備考", max: 80, from: (u) => u.note },
    { k: "until", label: "有効期限", req: 1, date: 1, auto: (v) => v.renew === "する", from: (u) => u.until },
    { k: "visit", label: "ネット予約のとき", opts: ["来店日も期限まで", "来店日が期限のあとでもよい"], only: 1, def: "来店日も期限まで" },
    { k: "renew", label: "自動更新", opts: ["する", "しない"], from: (u) => u.renew ? "する" : "しない", hint: "「する」なら、期限が1か月ずつ延びます" },
    { k: "courses", label: "このクーポンが使えるコース", pick: 1 }],
    check: (u, own, v, ch) => ch.length && v.renew === "しない" && v.until < today() ? `期限（${v.until}）が過ぎています。食べログは、過ぎた期限のままでは保存できません。統一の画面の「期限」を「この日まで」にして、先の日付を入れてください。` : "" },
  gnavi: { name: "ぐるなび", cnt: lenHalf, most: 12, seen: 6, fields: [
    { ...SHOW, label: "PC・モバイルへの表示" },
    { k: "kind", label: "クーポンの種類", opts: ["通常クーポン", "ランチクーポン"], from: (u) => u.time === "lunch" ? "ランチクーポン" : "通常クーポン" },
    { k: "time", label: "利用可能な時間帯", opts: Object.values(TIME), from: (u) => TIME[u.time] },
    { k: "content", label: "クーポン内容", req: 1, max: 45, from: (u) => u.title },
    ...[0, 1, 2, 3, 4].map((i) => ({ k: "c" + (i + 1), g: "cond", label: `利用条件 ${i + 1}）`, max: 25, from: (u) => lines(u)[i] || "" })),
    { k: "renew", label: "クーポン有効期限", opts: ["自動更新", "期間指定", "表示しない"], from: (u) => u.renew ? "自動更新" : "期間指定", hint: "「自動更新」なら、翌月の末日へ延びます" },
    // 過ぎた開始日は、ぐるなびが今日に変える。もう始まっているクーポンは、今のまま（違いにしない）
    { k: "start", label: "開始日", req: 1, date: 1, only: 1, fresh, hide: (v) => !period(v), hint: "今日から29日先まで選べます。過ぎた日は、保存した日になります", fix: (x, now, v) => !period(v) || x > today() ? x : now && period(now) && now.start && now.start <= today() ? now.start : today() },
    { k: "until", label: "終了日", req: 1, date: 1, fresh, auto: (v) => !period(v), hide: (v) => !period(v), from: (u) => u.until },
    { k: "courses", label: "コース設定", pick: 1, most: 5 }],
    check: (u, own, v, ch) => ch.some((k) => /^c\d$/.test(k)) && lines(u).length > 5 && !["c1", "c2", "c3", "c4", "c5"].some((k) => own[k] !== undefined) ? `条件が${lines(u).length}つあります。ぐるなびは5つまでなので、6つ目からは入りません。短くまとめてください。` : !ch.length || !period(v) || !v.until ? "" : v.until < today() ? `終了日（${v.until}）が過ぎています。期限を「自動で延ばす」にするか、「この日まで」に先の日付を入れてください。` : v.start > v.until ? "開始日が、終了日よりあとになっています。" : ch.includes("start") && v.start > today(29) ? "ぐるなびの開始日は、今日から29日先までしか選べません。" : ch.includes("until") && v.until > today(729) ? "ぐるなびの終了日は、今日から2年先までしか選べません。" : "" },
  // groups = 並び順は、出している物・出していない物ごと。seat = 使えるコースの一覧にある「席のみのご予約」
  retty: { name: "Retty", cnt: (v) => String(v ?? "").length, most: 30, groups: 1, fields: [
    { ...SHOW, label: "掲載ステータス" },
    { k: "content", label: "タイトル", req: 1, max: 100, from: (u) => u.title },
    { k: "note", label: "説明", max: 100, from: (u) => u.note },
    { k: "terms", label: "提示条件・利用条件", max: 150, from: (u) => rFits(u) ? rBoth(u) : rTerms(u) },
    { k: "caution", label: "注意事項", max: 200, from: (u) => rFits(u) ? "" : u.present },
    { k: "until", label: "使用期限（終わりの日）", date: 1, from: (u) => u.renew ? "" : u.until, hint: "空のままなら、期限なしになります。Rettyには「自動で延ばす」がありません" },
    { k: "type", label: "クーポンの利用タイプ", opts: ["ネット予約時利用クーポン", "来店時提示クーポン"], only: 1, def: "ネット予約時利用クーポン", hint: "来店時提示にすると、コースは選べません" },
    { k: "seat", label: "席のみのご予約", opts: ["利用可", "利用不可"], hide: walk, from: (u) => u.seat ? "利用可" : "利用不可", fix: (x, now, v) => walk(v) ? "利用不可" : x },
    { k: "courses", label: "利用可能コース", pick: 1, hide: walk, fix: (x, now, v) => walk(v) ? "" : x }],
    check: (u, own, v, ch, now) => !ch.length ? "" : !walk(v) && !v.courses && v.seat !== "利用可" ? "Rettyのネット予約時利用クーポンは、使えるコースが1つ以上要ります。コースを選ぶか、利用タイプを「来店時提示クーポン」にしてください。"
      : !ch.includes("until") ? "" : v.until && v.until < today() ? `使用期限（${v.until}）が過ぎています。先の日付を入れるか、空にしてください。` : now?.show === "非表示" && v.show !== "表示" ? "Rettyは、お客様に出していない間は使用期限を変えられません。「お客様に見せる」にしてから変えるか、期限を元に戻してください。" : "" },
};
/* 並び順。出している物・出していない物で一覧が分かれている媒体は、その順にまとめる */
const GROUP = ["表示", "非表示", "下書き"];
export const groupIds = (m, coupons, ids) => { if (!COUPON[m].groups) return ids; const g = (id) => GROUP.indexOf(coupons.find((c) => c.id === id)?.now.show); return ids.map((id, i) => [id, g(id), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map((x) => x[0]); };
/* 使えるコース。欄の値は、媒体のコース番号を「,」でつないだ文（お店のパソコンの coupon-form.js の picksOf と同じ形）。
   統一の内容 u.courses = コース管理のコース（家族の番号 key）の一覧。無ければ「媒体ごとの今の設定のまま」
   px = { courses: [{ key, name, price, ids: { 媒体: 番号 } }], media: { 媒体: [{ id, name, ok=新しく選べる }] } } */
export const idsIn = (v) => String(v ?? "").split(",").filter(Boolean);
export const picksOf = (m, ids) => (m !== "gnavi" ? ids.map(String).sort((a, b) => a - b) : ids.map((x) => String(x).replace(/^course/, ""))).join(",");
export function pickVals(u, m, now, px) {
  const cur = idsIn(now?.courses);
  if (!Array.isArray(u.courses) || !px) return cur.join(",");
  const ok = new Set((px.media[m] ?? []).filter((x) => x.ok).map((x) => x.id)), known = new Set(px.courses.map((c) => c.ids[m]).filter(Boolean));
  const want = u.courses.map((k) => px.courses.find((c) => c.key === k)?.ids[m]).filter((i) => i && (cur.includes(i) || ok.has(i)));
  // コース管理に無いコースは、そのまま残す。今の順は変えないで、足す分を後ろに付ける
  return picksOf(m, [...cur.filter((i) => !known.has(i) || want.includes(i)), ...want.filter((i) => !cur.includes(i))]);
}
/* 選んだのに、その媒体では選べないコースの名前 */
export const pickLost = (u, m, now, px) => Array.isArray(u.courses) && px ? px.courses.filter((c) => u.courses.includes(c.key) && !idsIn(pickVals(u, m, now, px)).includes(c.ids[m])).map((c) => c.name) : [];
/* 統一の内容でまだ選んでいないときの、媒体の今の選び方。nows = { 媒体: 今の内容 }。媒体どうしで違えば mixed */
export function guessPicks(nows, px) {
  const sets = Object.entries(nows).map(([m, now]) => px.courses.filter((c) => c.ids[m] && idsIn(now?.courses).includes(c.ids[m])).map((c) => c.key)), first = sets[0] ?? [];
  // 片方の媒体に載せていないコースは、違いに数えない
  const mixed = Object.keys(nows).some((a, i) => Object.keys(nows).some((b, j) => sets[i].some((k) => px.courses.find((c) => c.key === k).ids[b] && !sets[j].includes(k))));
  return { keys: px.courses.map((c) => c.key).filter((k) => sets.some((x) => x.includes(k))), mixed, any: first.length > 0 };
}

const fieldsOf = (m) => COUPON[m].fields.filter((f) => !f.list);
export const emptyU = () => ({ title: "", terms: [], present: "", note: "", time: "both", seat: true, renew: true, until: "", sep: "/" });

/* 入れたい内容。own（媒体だけの内容）→ 統一の内容 → 今の媒体の内容 の順 */
export function valsOf(row, m, now, px) {
  const x = row.media[m] || {}, own = x.own || {}, o = {};
  for (const f of fieldsOf(m)) {
    const mine = f.g ? fieldsOf(m).some((q) => q.g === f.g && own[q.k] !== undefined) : own[f.k] !== undefined;
    o[f.k] = String(mine ? own[f.k] ?? x.vals?.[f.k] ?? now?.[f.k] ?? "" : f.pick ? pickVals(row.u, m, now, px) : f.from ? f.from(row.u) ?? "" : now?.[f.k] ?? (now ? "" : f.def ?? ""));
  }
  for (const f of fieldsOf(m)) if (f.auto?.(o) && now?.[f.k] !== undefined) o[f.k] = now[f.k]; // 自動で延びる期限は、媒体にまかせる
  for (const f of fieldsOf(m)) if (f.fix) o[f.k] = f.fix(o[f.k], now, o);
  return o;
}
/* now が無い = これから新しく作る。そのときの ch は、入れる欄の全部 */
/* 媒体の1つ分: 入れたい内容 v・今と違う欄 ch・直さないと入らない欄 ng・その媒体だけの内容になっている欄 own */
export function look(row, m, now, px) {
  const d = COUPON[m], v = valsOf(row, m, now, px), own = row.media[m]?.own || {}, ch = [], ng = [], mine = [];
  for (const f of fieldsOf(m)) {
    if ((f.from || f.pick) && valsOf({ ...row, media: { ...row.media, [m]: { ...row.media[m], own: Object.fromEntries(Object.entries(own).filter(([k]) => k !== f.k && !(f.g && fieldsOf(m).find((q) => q.k === k)?.g === f.g))) } } }, m, now, px)[f.k] !== v[f.k]) mine.push(f.k);
    if (f.hide?.(v)) continue;
    if (now ? flat(now[f.k]) !== flat(v[f.k]) || f.fresh?.(now) : !f.auto?.(v)) ch.push(f.k);
    if ((f.max && d.cnt(v[f.k]) > f.max) || (f.req && !v[f.k].trim() && (now || !f.auto?.(v)))) ng.push(f.k);
  }
  const over = fieldsOf(m).find((f) => f.pick && f.most && ch.includes(f.k) && idsIn(v[f.k]).length > f.most);
  return { v, ch, ng, own: mine, warn: (d.check ? d.check(row.u, own, v, ch, now) : "") || (over ? `使えるコースが${idsIn(v[over.k]).length}つ選ばれています。${d.name}は${over.most}つまでなので、「${over.label}」で減らしてください。` : "") };
}

/* 媒体のクーポンから、統一の内容を起こす。食べログがあれば食べログの文、無ければぐるなびの文 */
const splitTerms = (v) => String(v ?? "").split(/(?<!\d)[\/／]|[\/／](?!\d)/).map((x) => x.trim()).filter(Boolean);
export function guessU(f) { // f = { tabelog: {...}, gnavi: {...}, retty: {...} }（結びついた媒体の、今の内容）
  const u = emptyU(), t = f.tabelog, g = f.gnavi, r = f.retty;
  if (r) Object.assign(u, { title: r.content, terms: splitTerms(r.terms), note: r.note, seat: r.seat === "利用可", renew: !r.until, until: r.until || "" });
  if (g) { Object.assign(u, emptyU()); u.title = g.content; u.terms = [g.c1, g.c2, g.c3, g.c4, g.c5].filter(Boolean); u.time = Object.keys(TIME).find((k) => TIME[k] === g.time) || "both"; u.renew = g.renew !== "期間指定"; u.until = g.until || ""; }
  if (t) Object.assign(u, { title: t.content, terms: splitTerms(t.terms), sep: /／/.test(t.terms) && !/\//.test(t.terms) ? "／" : "/", present: t.when, note: t.note, seat: t.seat === "利用可", renew: t.renew === "する", until: t.until });
  return u;
}
/* 結んだばかりの媒体: 今の内容が変わらないように、統一の内容と違う欄を「その媒体だけの内容」にする */
export function linkOwn(u, m, no, now, px) {
  const x = { no: String(no), own: {}, vals: { ...now }, base: { ...now } }, fs = fieldsOf(m);
  let v; // 2回目は、自動更新か期間指定かが決まったあとの、期限の日付のため
  for (let n = 0; n < 2; n++) for (const f of (v = valsOf({ u, media: { [m]: x } }, m, now, px), fs)) if ((f.from || f.pick) && now[f.k] !== undefined && v[f.k] !== now[f.k]) for (const q of f.g ? fs.filter((y) => y.g === f.g) : [f]) x.own[q.k] = String(now[q.k] ?? "");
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

/* ---- コース（2026-12-28・今は見本の画面 course-form.html だけが使う）----
   媒体のコース編集画面の欄を、画面と同じ並びで。k = supabase/functions/course-api/formats.ts の key（中身と字数はあちらで作る）。
   食べログ・ぐるなび・Retty は 2026-12-28 に本物の編集画面で並びと言葉を確かめた。ホットペッパーは前に控えた欄（1/1 のあとに並びを確かめる）
   s = 見出し、rest = 管理システムではまだ扱わない欄（今の設定のまま変えない）、group = 飲み放題などの箱（数が変わる） */
const YN = [["受け付ける", "対応"], ["受け付けない", "非対応"]], HAVE = [["あり", "あり"], ["なし", "なし"]];
export const COURSE = {
  tabelog: { name: "食べログ", rows: [
    { s: "コース入力" },
    { k: "select_display_status", label: "掲載設定", req: 1, opts: [["掲載する", "掲載"], ["掲載しない", "非掲載"]] },
    { k: "published_on", label: "掲載期間（はじめ）", t: "date" }, { k: "expired_on", label: "掲載期間（おわり）", t: "date" },
    { k: "yoyaku_accept_flag", label: "ネット予約", req: 1, opts: YN }, { rest: "ネット予約受付先" },
    { k: "title", label: "コース名", req: 1, t: "line" }, { k: "photo", label: "コース写真", t: "photo" },
    { k: "real_price", label: "コース料金", req: 1, t: "num", unit: "円（税込）" }, { k: "catalog_price", label: "定価", t: "num", unit: "円（税込）" },
    { k: "food_count", label: "コース品数", t: "num", unit: "品" }, { k: "description", label: "コース説明", t: "area" }, { k: "content", label: "コース内容", t: "area" },
    { k: "freedrink_flag", label: "飲み放題", opts: HAVE }, { k: "over_3h_freedrink_flag", label: "3時間以上の飲み放題", opts: HAVE }, { k: "freedrink_only_flag", label: "飲み放題のみ", opts: [["はい", "はい"], ["いいえ", "いいえ"]] },
    { k: "precaution", label: "注意事項", t: "area" }, { k: "owner_question1", label: "予約時の質問事項" }, { rest: "キャンセルポリシー" },
    { s: "予約受付ルール" }, { rest: "利用可能時間" }, { k: "sitting_minutes", label: "お客様の滞在時間", t: "num", unit: "分" }, { rest: "予約受付締切" },
    { k: "min_member", label: "利用可能人数（最少）", t: "num", unit: "名" }, { k: "max_member", label: "利用可能人数（最多）", t: "num", unit: "名" },
    { rest: "利用可能日" }, { rest: "利用可能な席種" }, { rest: "紐づくクーポン" }] },
  gnavi: { name: "ぐるなび", rows: [
    { s: "ネット予約の設定" }, { rest: "ネット予約受付" }, { rest: "幹事プログラム" }, { rest: "ネット予約特典" }, { rest: "お店からの質問" },
    { s: "コースの基本情報" },
    { k: "COURSE_TYPE", label: "種類", opts: ["コース料理（飲み物代別）", "食べ放題（飲み物代別）", "コース料理+飲み放題", "食べ放題+飲み放題", "飲み放題", "席のみ（当日注文）"].map((x) => [x, x]) },
    { k: "COURSE_NAME", label: "名称", req: 1, t: "line" }, { k: "minPeople", label: "注文可能な人数（最小）", req: 1, t: "num", unit: "名" }, { k: "maxPeople", label: "注文可能な人数（最大）", t: "num", unit: "名" },
    { k: "COURSE_BASE_PRICE_TAX_IN", label: "料金", req: 1, t: "num", unit: "円（税込）" }, { k: "COURSE_DISCOUNT_PRICE_TAX_IN", label: "割引後の料金", t: "num", unit: "円（税込）" },
    { rest: "来店時間" }, { rest: "予約期限" }, { k: "periodStart", label: "開催期間（はじめ）", t: "date" }, { k: "periodEnd", label: "開催期間（おわり）", t: "date" },
    { k: "COURSE_OFFER_TIME", label: "提供時間（制限時間）", req: 1, t: "num", unit: "分制" }, { k: "COURSE_EXP", label: "特徴（PR）", req: 1, t: "area" }, { rest: "利用条件" },
    { s: "お料理の情報" }, { k: "COURSE_ALL_EAT_CONTENT", label: "内容", req: 1, t: "area" }, { k: "COURSE_ITEM_COUNT", label: "品数", t: "num", unit: "品" }, { rest: "食べ放題の制限時間" }, { k: "MENUNOTE", label: "料理の備考", t: "area" },
    { s: "お飲み物の情報" }, { k: "COURSE_ALL_DRINK_TIME", label: "飲み放題の制限時間", t: "num", unit: "分" }, { k: "COURSE_ALL_DRINK_TIME_LO", label: "ラストオーダー", t: "num", unit: "分前" }, { group: "飲み物" }, { rest: "ドリンクの備考" },
    { s: "コースの写真" }, { k: "photo", label: "写真（10枚まで）", t: "photo" },
    { s: "検索・その他の注意事項" }, { rest: "検索キーワード" }, { rest: "時間帯" }, { group: "その他の注意事項" }] },
  hotpepper: { name: "ホットペッパー", rows: [
    { s: "コースの内容" },
    { k: "courseName", label: "コース名", req: 1, t: "line" }, { k: "courseCopy", label: "コース説明", t: "area" }, { k: "photo", label: "写真", t: "photo" },
    { k: "coursePrice", label: "コース料金", req: 1, t: "num", unit: "円（税込）" }, { k: "coursePriceNote", label: "料金注釈" }, { k: "courseItemQty", label: "品数", t: "num", unit: "品" },
    { k: "courseMenuDetail", label: "コース内容", t: "area" }, { k: "courseCondition", label: "補足事項", t: "area" },
    { s: "飲み放題" }, { k: "freeDrinkCatch", label: "飲み放題の説明", t: "area" }, { group: "飲み放題の種類と内容" },
    { s: "予約の受け付け" }, { k: "netReserveCheck", label: "ネット予約", opts: YN.map(([v]) => [v, v]) }, { k: "receiptStart", label: "受付できる期間（はじめ）", t: "date" }, { k: "receiptEnd", label: "受付できる期間（おわり）", t: "date" },
    { k: "keepMinutes", label: "確保時間", t: "num", unit: "分" }, { k: "minNumber", label: "利用人数（最少）", t: "num", unit: "名" }, { k: "maxNumber", label: "利用人数（最多）", t: "num", unit: "名" }] },
  retty: { name: "Retty", rows: [
    { s: "コース編集" }, { rest: "掲載ステータス" }, { k: "publish_from", label: "掲載期間（はじめ）", t: "date" }, { k: "publish_to", label: "掲載期間（おわり）", t: "date" }, { rest: "コース提供期間" },
    { k: "course_name", label: "コースの名前", req: 1, t: "line" }, { k: "photo", label: "コース写真", t: "photo" },
    { k: "price", label: "表示価格", req: 1, t: "num", unit: "円（税込）" }, { k: "original_price", label: "割引前価格", t: "num", unit: "円（税込）" },
    { k: "appeal_point", label: "コースのアピールポイント", t: "area" }, { k: "contents", label: "コース内容（料理・飲み物等）", t: "area" },
    { k: "reserve_minimum_time", label: "コース別の席時間", t: "num", unit: "時間" }, { rest: "食べ放題" }, { k: "all_you_can_drink", label: "飲み放題", opts: HAVE },
    { k: "persons_min", label: "注文可能人数（最低）", t: "num", unit: "名" }, { k: "persons_max", label: "注文可能人数（最高）", t: "num", unit: "名" },
    { rest: "予約開始可能時間帯" }, { rest: "予約可能曜日" }, { rest: "予約可能席" }, { rest: "予約受付期限" },
    { k: "web_entry", label: "ネット予約受付可否", opts: [["受け付ける", "ネット予約可"], ["受け付けない", "ネット予約不可"]] }, { k: "notes", label: "注意事項", t: "area" }, { rest: "利用可能クーポン" }] },
};
