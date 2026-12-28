// @ts-nocheck  画面の見本（courses.html?demo=1）がこのファイルをそのまま JavaScript として読むので、型と import は書かない。
// コースを媒体ごとの形に整える純粋な関数だけ（AIは使わない。同じ入力なら、いつも同じ結果）。

// ---- 字数の数え方（媒体の画面の表示に合わせる）----
// 半角（英数字・記号・半角カナ）の数と、改行を除いた全体の数
const halfSum = (s) => { const t = String(s).replace(/\n/g, ""); return t.length - (t.match(/[\u0020-\u007e\uff61-\uff9f]/g)?.length ?? 0) / 2; };
const COUNT = {
  tabelog: (s) => s.length, // 半角も全角も、改行も1字
  hotpepper: halfSum, // 半角は0.5字（小数のまま）
  gnavi: (s) => Math.ceil(halfSum(s)), // 半角は0.5字で、合計を切り上げ
  retty: (s) => s.length + (s.match(/\n/g)?.length ?? 0), // 半角も全角も1字、改行は2字
};
export const countChars = (media, s) => COUNT[media](s);

const text = (v) => String(v ?? "").replace(/\r\n?/g, "\n").trim();
export const drinkTime = (m) => m % 60 === 0 ? `${m / 60}H` : `${m}分`;
export const taxOut = (p) => p > 0 && (p * 10) % 11 === 0 ? (p * 10) / 11 : null; // 割り切れないときは null

export function courseTitle(c, dishes, drink, { prefix = true, ex = true } = {}) {
  const head = text(c.headline) ? `【${text(c.headline)}＜${text(c.name)}＞】` : `【${text(c.name)}】`;
  const d = drink ? `${drinkTime(drink.minutes)}飲み放題${dishes.length ? "付" : ""}` : "";
  const n = dishes.length ? `全${dishes.length}品` : "";
  const out = ex ? taxOut(c.price_in) : null;
  const price = !(c.price_in > 0) ? "" : out ? `${out}円(税込${c.price_in}円)` : `税込${c.price_in}円`;
  return (prefix ? text(c.prefix) : "") + head + d + n + price;
}
// 字数の少ない媒体では、入るまで短くする（①そのまま ②税抜を省く ③季節の言葉も省く）。それでも超えたら③のまま知らせる
// head（その媒体だけの、頭に付ける言葉）は省かない。字数には入れる（付けるのは preview）
function fitTitle(media, max, c, ds, d, head) {
  const c3 = [{}, { ex: false }, { ex: false, prefix: false }].map((o) => courseTitle(c, ds, d, o));
  return c3.find((t) => countChars(media, head + t) <= max) ?? c3[2];
}

const foodLines = (c, dishes) => [
  text(c.top_note),
  dishes.map((x) => "◆" + text(x.name) + (!text(x.note) ? "" : /^[+＋※]/.test(text(x.note)) ? "\n" + text(x.note) : `（${text(x.note)}）`)).join("\n"),
  text(c.dishes_note),
].filter(Boolean).join("\n\n"); // まとまりの間は1行空ける（今の掲載と同じ形）
export function courseContent(c, dishes, drink) { // 食べログは、飲み放題の中身もここに入れる
  return [foodLines(c, dishes), drink && text(drink.body) ? "＜飲み放題内容＞\n" + text(drink.body) : ""].filter(Boolean).join("\n\n");
}

// 飲み放題の本文を、見出し（【…】・◆◆・◇◇・◆◇ で始まる行）で区切る
export function drinkSections(body) {
  const intro = [], sections = [];
  for (const line of text(body).split("\n").map((x) => x.trim()).filter(Boolean)) {
    const b = line.match(/^【([^】]*)】(.*)$/);
    if (b) sections.push({ name: b[1].trim(), head: `【${b[1].trim()}】`, lines: b[2].trim() ? [b[2].trim()] : [] });
    else if (/^(◆◆|◇◇|◆◇)/.test(line)) sections.push({ name: line, head: line, lines: [] });
    else (sections.length ? sections[sections.length - 1].lines : intro).push(line);
  }
  return { intro: intro.join("\n"), sections };
}
// ホットペッパーは1行にまとめる（「♪」で終わる文の後は空白、ほかは「/」）
const oneLine = (lines) => lines.reduce((a, l) => a ? a + (a.endsWith("♪") ? " " : "/") + l : l, "");

const GNAVI_DRINKS = ["ノンアルコール", "ビール", "焼酎", "日本酒", "梅酒", "ワイン", "シャンパン", "ウィスキー", "カクテル", "サワー", "ラム", "ウォッカ", "テキーラ", "ジン", "ブランデー", "リキュール", "中国酒", "マッコリ", "ソフトドリンク"];
export function gnaviDrinkKind(heading) {
  const name = String(heading).replace(/[【】◆◇]/g, "").trim();
  if (name.includes("お茶割")) return "その他";
  const hit = GNAVI_DRINKS.find((k) => name.includes(k)) ?? (/ウイスキー|ハイボール/.test(name) ? "ウィスキー" : null);
  return hit ?? (name.includes("その他") || !name ? "その他" : `その他：${name}`);
}

// ---- 媒体ごとの項目（順番は画面どおり）----
const f = (key, label, value, max = null, required = false, extra = {}) => ({ key, label, value, max, required, ...extra });
const no = (n) => String(n).padStart(2, "0");
const yesNo = (v) => v ? "受け付ける" : "受け付けない";
// 飲み放題の箱（20個まで）。入りきらないときは、止めるための項目を1つ出す
function drinkBoxes(sections, prefix, group, make) {
  const out = sections.slice(0, 20).flatMap((sec, i) => make(sec, prefix + no(i + 1), i + 1).map((x) => ({ ...x, group })));
  if (sections.length > 20) out.push(f(prefix + "More", "入りきらない飲み放題", `あと${sections.length - 20}個が入りません`, null, false, { group, fixed: true, problem: "飲み放題の見出しは20個までです" }));
  return out;
}
const photo = (c) => f("photo", "写真", c.photo_url);

export const MEDIA = {
  tabelog: {
    name: "食べログ",
    items: (c, ds, d) => [
      f("title", "コース名", courseTitle(c, ds, d), 100, true),
      f("real_price", "売価（税込）", c.price_in, null, true),
      f("catalog_price", "定価（税込）", c.list_price_in),
      f("food_count", "品数", ds.length || ""),
      f("description", "コース説明", c.description, 300),
      f("content", "コース内容", courseContent(c, ds, d), 2000),
      f("precaution", "注意事項", c.caution, 200),
      f("freedrink_flag", "飲み放題", d ? "あり" : "なし"),
      f("over_3h_freedrink_flag", "3時間以上の飲み放題", d && d.minutes >= 180 ? "あり" : "なし"),
      f("freedrink_only_flag", "飲み放題のみ", d && !ds.length ? "はい" : "いいえ"),
      f("yoyaku_accept_flag", "ネット予約", yesNo(c.net_reservation), null, true),
      f("select_display_status", "掲載", c.status === "active" ? "掲載する" : "掲載しない", null, true),
      f("published_on", "掲載開始日", c.starts_on),
      f("expired_on", "掲載終了日", c.ends_on),
      f("sitting_minutes", "滞在時間（分）", c.stay_minutes),
      f("min_member", "利用人数（最少）", c.min_people),
      f("max_member", "利用人数（最多）", c.max_people),
      f("owner_question1", "予約時の質問", c.question),
      photo(c),
    ],
  },
  hotpepper: {
    name: "ホットペッパー",
    items: (c, ds, d, head) => {
      const { intro, sections } = drinkSections(d?.body);
      return [
        f("courseName", "コース名", fitTitle("hotpepper", 45, c, ds, d, head), 45, true),
        f("courseCopy", "コース説明", c.description, 180),
        f("coursePrice", "コース料金（税込）", c.price_in, null, true),
        f("coursePriceNote", "料金注釈", "", 40),
        f("courseItemQty", "品数", ds.length || ""),
        f("courseMenuDetail", "コース内容", foodLines(c, ds), 1000, false, { maxLines: 50 }),
        f("courseCondition", "補足事項", c.caution, 160),
        f("freeDrinkCatch", "飲み放題の説明", oneLine(intro ? intro.split("\n") : []), 150),
        ...drinkBoxes(sections, "freeDrink", "飲み放題の種類と内容", (sec, key, i) => [
          f(key + "_kind", `${i}行目の種類`, sec.head, 40),
          f(key + "_body", `${i}行目の内容`, oneLine(sec.lines), 150),
        ]),
        f("netReserveCheck", "ネット予約", yesNo(c.net_reservation)),
        f("receiptStart", "受付できる期間（はじめ）", c.starts_on),
        f("receiptEnd", "受付できる期間（おわり）", c.ends_on),
        f("keepMinutes", "確保時間（分）", c.stay_minutes),
        f("minNumber", "利用人数（最少）", c.min_people),
        f("maxNumber", "利用人数（最多）", c.max_people),
        photo(c),
      ];
    },
  },
  gnavi: {
    name: "ぐるなび",
    items: (c, ds, d, head) => {
      const { intro, sections } = drinkSections(d?.body);
      const listed = c.list_price_in > 0;
      return [
        f("COURSE_TYPE", "種類", d ? (ds.length ? "コース料理+飲み放題" : "飲み放題") : "コース料理（飲み物代別）"),
        f("COURSE_NAME", "名称", fitTitle("gnavi", 50, c, ds, d, head), 50, true),
        f("minPeople", "注文可能な人数（最小）", c.min_people, null, true),
        f("maxPeople", "注文可能な人数（最大）", c.max_people),
        f("COURSE_BASE_PRICE_TAX_IN", "料金（税込）", listed ? c.list_price_in : c.price_in, null, true),
        f("COURSE_DISCOUNT_PRICE_TAX_IN", "割引後の料金（税込）", listed ? c.price_in : ""),
        f("periodStart", "開催期間（はじめ）", c.starts_on),
        f("periodEnd", "開催期間（おわり）", c.ends_on),
        f("COURSE_OFFER_TIME", "滞在時間（分）", c.stay_minutes),
        f("COURSE_EXP", "コース説明", c.description, 150, false, { soft: true }), // ぐるなびの画面では「150文字以内[推奨]」。超えても保存できる
        f("COURSE_ALL_EAT_CONTENT", "内容", foodLines(c, ds), 650, ds.length > 0, { maxLines: 50 }),
        f("COURSE_ITEM_COUNT", "品数", ds.length || ""),
        f("MENUNOTE", "料理の備考", intro, 100),
        f("COURSE_ALL_DRINK_TIME", "飲み放題の時間（分）", d?.minutes),
        f("COURSE_ALL_DRINK_TIME_LO", "ラストオーダー（分前）", d?.last_order_minutes),
        ...drinkBoxes(sections, "drink", "飲み物", (sec, key, i) => [
          f(key + "_kind", `${i}つ目の分類`, gnaviDrinkKind(sec.name), 20),
          f(key + "_body", `${i}つ目の内容`, sec.lines.join("\n"), 300, false, { maxLines: 5 }),
        ]),
        ...text(c.caution).split(/[※\n]/).map((x) => x.trim()).filter(Boolean).map((x, i) => f("NOTICE" + no(i + 1), `その他の注意事項 ${i + 1}`, x, 150, false, { group: "その他の注意事項" })),
        photo(c),
      ];
    },
  },
};
MEDIA.retty = {
  name: "Retty",
  items: (c, ds, d) => [
    f("course_name", "コースの名前", courseTitle(c, ds, d), 300, true),
    f("price", "表示価格（税込）", c.price_in, null, true),
    f("original_price", "割引前価格（税込）", c.list_price_in),
    f("appeal_point", "アピールポイント", c.description, 500),
    f("contents", "コース内容（料理・飲み物等）", courseContent(c, ds, d), 2000), // 食べログと同じで、飲み放題の中身もここに入れる
    f("reserve_minimum_time", "コース別の席時間（時間）", c.stay_minutes ? c.stay_minutes / 60 : ""),
    f("all_you_can_drink", "飲み放題", d ? "あり" : "なし"),
    f("persons_min", "注文可能人数（最低）", c.min_people),
    f("persons_max", "注文可能人数（最高）", c.max_people),
    f("web_entry", "ネット予約", yesNo(c.net_reservation)),
    f("notes", "注意事項", c.caution, 1000),
    f("publish_from", "掲載期間（はじめ）", c.starts_on),
    f("publish_to", "掲載期間（おわり）", c.ends_on),
    photo(c),
  ],
};
// 前回入れた箱が今は無い（飲み放題の行や注意事項を減らした）ときは、空の項目を出して「消す」ことが分かるようにする
const BOX = /^(freeDrink(\d\d)_(kind|body)|drink(\d\d)_(kind|body)|NOTICE(\d\d))$/;
const goneLabel = (key) => {
  const n = Number(key.match(/\d\d/)[0]), part = key.endsWith("_kind") ? "の種類" : "の内容";
  return key.startsWith("NOTICE") ? [`その他の注意事項 ${n}`, "その他の注意事項"] : key.startsWith("free") ? [`${n}行目${part}`, "飲み放題の種類と内容"] : [`${n}つ目${part}`, "飲み物"];
};

// この媒体だけの言葉を付ける。コース名は一番前、内容は一番最初（1行空ける）。もう付いているときは足さない
const TITLE_KEYS = ["title", "courseName", "COURSE_NAME", "course_name"], BODY_KEYS = ["content", "courseMenuDetail", "COURSE_ALL_EAT_CONTENT", "contents"];
export function decorate(key, value, listing) {
  const v = text(value), head = text(listing?.title_prefix), extra = text(listing?.extra_text);
  if (TITLE_KEYS.includes(key)) return head && !v.startsWith(head) ? head + v : v;
  if (BODY_KEYS.includes(key)) return extra && !v.startsWith(extra) ? [extra, v].filter(Boolean).join("\n\n") : v;
  return v;
}
// 項目ごとの表。listing は反映の記録（この媒体だけの言い換え・前回入れた内容）
export function preview(media, course, dishes, drink, listing) {
  const def = MEDIA[media];
  if (!def) return null;
  const over = listing?.overrides ?? {}, snap = listing?.published_snapshot ?? null;
  const items = def.items(course, dishes, drink, text(listing?.title_prefix));
  for (const [key, v] of Object.entries(snap ?? {})) {
    if (!v || !BOX.test(key) || items.some((x) => x.key === key)) continue;
    const [label, group] = goneLabel(key);
    items.push(f(key, label, "", null, false, { group, fixed: !over[key] })); // この媒体だけの文として残してある欄は、消す物に数えない
  }
  return items.map((it) => {
    const auto = text(it.value);
    const overridden = it.key !== "photo" && !it.fixed && typeof over[it.key] === "string";
    const base = overridden ? text(over[it.key]) : auto; // この媒体だけの言葉を付ける前
    const value = it.fixed ? base : decorate(it.key, base, listing);
    const len = countChars(media, value), lines = value ? value.split("\n").length : 0;
    const problems = [
      it.max && !it.soft && len > it.max ? `${it.label}が${it.max}字を超えています（いま${len}字）` : "",
      it.maxLines && lines > it.maxLines ? `${it.label}が${it.maxLines}行を超えています（いま${lines}行）` : "",
      it.problem ?? "",
    ].filter(Boolean);
    const before = snap ? String(snap[it.key] ?? "") : null;
    return { ...it, value, base, auto, overridden, len, lines, problems, over: problems.length > 0, changed: !!snap && before !== value, before };
  });
}
export const snapshotOf = (items) => Object.fromEntries(items.map((x) => [x.key, x.value]));
// ---- 時期ごとの内容（同じコース family の中の1つ1つ）----
// today: 日本の今日 "YYYY-MM-DD"
export function phaseOf(course, today) {
  if (course.status === "draft") return "draft";
  if (course.status === "ended" || (course.apply_to && course.apply_to < today)) return "past";
  return course.apply_from && course.apply_from > today ? "next" : "now";
}
export const familyId = (c) => c.family_id ?? c.id;
export const familyOf = (courses, c) => courses.filter((k) => familyId(k) === familyId(c));
const isLive = (family, today) => family.some((k) => ["now", "next"].includes(phaseOf(k, today)));
const since = (c) => c.apply_from ?? "";

// opt: { today, family: 同じコースの内容の全部, logs: 入れた記録 [{course_id, media, kind, at}] }
export function stateOf(media, course, dishes, drink, listing, { today = "", family = Array(0), logs = Array(0) } = {}) {
  const has = !!listing?.published_snapshot && !listing.removed_at; // いま媒体に載っている記録がある
  if (listing?.enabled === false) return has ? "取り下げが必要" : "出さない";
  if (today && has && phaseOf(course, today) === "past" && !isLive(family, today)) return "取り下げが必要";
  if (!has) return "未記録";
  const ids = family.map((k) => k.id);
  const last = logs.filter((l) => l.media === media && ids.includes(l.course_id)).reduce((a, l) => !a || l.at >= a.at ? l : a, null);
  const later = last?.kind === "published" && family.find((k) => k.id === last.course_id);
  if (later && later.id !== course.id && since(later) > since(course)) return "次の内容を反映済み";
  return preview(media, course, dishes, drink, listing).some((x) => x.changed) ? "変更あり" : "反映済み";
}

// 日にちの予約（1/1 に自動で入る等）が、違う所を全部直してくれるなら、その日。1か所でも残るなら null（人の手がいる）
export function autoOn(items, plan) {
  const xs = items.filter((i) => i.changed);
  return plan && xs.length && xs.every((i) => Object.hasOwn(plan.changes ?? {}, i.key) && sameText(plan.changes[i.key], i.value)) ? plan.run_on : null;
}
// 媒体に入れた掲載期間が過ぎている（媒体の側で自動で終わるので、取り下げなくてよい）
const END_KEY = { tabelog: "expired_on", gnavi: "periodEnd", hotpepper: "receiptEnd", retty: "publish_to" };
const endedItself = (media, listing, today) => { const d = String(listing?.published_snapshot?.[END_KEY[media]] ?? ""); return /^\d{4}-\d\d-\d\d$/.test(d) && d < today; };
// コースではない物（席のみ・デザートプレート・飲み放題だけ）。料理の提供があるものだけをコースとする
export const notCourse = (title) => /席のみ|デザートプレート/.test(title) || (/飲み放題/.test(title) && !/コース|食べ飲み|食べ放題|全\d+品|[+＋]\s*\d*(時間|分)?飲み放題/.test(title));

const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
// その店の「媒体に入れる作業」。courses は { id, name, family_id, status, apply_from, apply_to, media: {媒体: 状態} }
// recorded: その店で、1度でも記録がある媒体（使い始めていない媒体の「未記録」は作業に出さない）
export function todosOf(courses, recorded, today) {
  const out = [], soon = addDays(today, 14), end = (c) => (c.apply_to ?? "9999") + since(c);
  for (const c of courses) {
    const phase = phaseOf(c, today);
    if (phase === "draft" || (phase === "next" && c.apply_from > soon)) continue;
    if (phase === "past") { // 後の内容が無いコースは、一番新しい内容で「取り下げる」だけを出す
      const family = familyOf(courses, c).filter((k) => k.status !== "draft");
      if (isLive(family, today) || family.reduce((a, k) => end(k) > end(a) ? k : a) !== c) continue;
    }
    for (const [media, s] of Object.entries(c.media)) {
      const kind = s === "自動で入る" ? "auto" : s === "取り下げが必要" ? (c.selfEnd?.[media] ? null : "remove") : phase === "past" ? null : s === "変更あり" ? "change" : s === "未記録" && recorded.includes(media) ? "new" : null;
      if (kind) out.push({ courseId: c.id, name: c.name, media, kind, due: c.autoOn?.[media] ?? (phase === "next" ? c.apply_from : null) });
    }
  }
  return out;
}

// 一覧の中身（サーバーと見本で同じものを使う）。courses は、見える店の内容の全部
export function listView(courses, { dishesOf, drinkOf, listingsOf, brandsOf, logs, nowOf, photosOf, planOf = (_m, _c, _l) => null }, today) {
  // お店ではなく看板ごとに見る（同じお店でも、看板によって出している媒体が違う）
  const recorded = {}, unitOf = (c) => `${c.store_id}|${c.brand_id ?? ""}`, units = new Map(courses.map((c) => [c.id, unitOf(c)]));
  for (const c of courses) {
    const r = recorded[unitOf(c)] ??= [];
    for (const l of listingsOf(c.id)) if ((l.published_at || l.published_snapshot) && !r.includes(l.media)) r.push(l.media);
  }
  const views = courses.map((c) => {
    const dishes = dishesOf(c.id), ls = listingsOf(c.id), drink = drinkOf(c), family = familyOf(courses, c);
    const state = Object.fromEntries(Object.keys(MEDIA).map((m) => [m, stateOf(m, c, dishes, drink, ls.find((l) => l.media === m), { today, family, logs })])), auto = {};
    for (const m of Object.keys(state)) if (state[m] === "変更あり") {
      const l = ls.find((x) => x.media === m), plan = planOf(m, c, l), on = plan && autoOn(preview(m, c, dishes, drink, l), plan);
      if (on) { state[m] = "自動で入る"; auto[m] = on; }
    }
    return {
      autoOn: auto, selfEnd: Object.fromEntries(ls.map((l) => [l.media, endedItself(l.media, l, today)])),
      id: c.id, store_id: c.store_id, brand_id: c.brand_id ?? null, family_id: familyId(c), name: c.name, headline: c.headline, prefix: c.prefix, price_in: c.price_in,
      status: c.status, version: c.version, apply_from: c.apply_from ?? null, apply_to: c.apply_to ?? null, phase: phaseOf(c, today),
      dishCount: dishes.length, media: state, sort_order: c.sort_order ?? 0, net: !!c.net_reservation, drinkMinutes: drink?.minutes ?? null,
      cards: Object.fromEntries(Object.keys(MEDIA).map((m) => { const l = ls.find((z) => z.media === m); return [m, cardOf(m, c, dishes, drink, l, nowOf(m, c, l), photosOf(c))]; })),
      enabled: Object.fromEntries(Object.keys(MEDIA).map((m) => [m, ls.find((l) => l.media === m)?.enabled !== false])),
      need: Object.keys(MEDIA).filter((m) => ["変更あり", "取り下げが必要"].includes(state[m]) || (state[m] === "未記録" && recorded[unitOf(c)].includes(m))),
      warnings: allWarnings(c, dishes, ls, brandsOf(c), today, family).length,
    };
  });
  const todos = {};
  for (const unit of new Set(units.values())) (todos[unit.split("|")[0]] ??= []).push(...todosOf(views.filter((v) => units.get(v.id) === unit), recorded[unit], today));
  return { courses: views, todos };
}
// ---- 媒体のページと同じ見え方（一覧の1枚分）----
export const TITLE_KEY = { tabelog: "title", hotpepper: "courseName", gnavi: "COURSE_NAME", retty: "course_name" };
// now: 媒体から読んだ今の値（crs_media_current の行。無ければ null）／ photos: このコースの写真（順番のまま、crops 付き）
export function cardOf(media, course, dishes, drink, listing, now, photos) {
  const f = now?.fields ?? {}, own = photosFor(media, photos)[0], list = (s) => String(s ?? "").split("|").map((x) => x.trim()).filter(Boolean);
  const url = own ? own.saved?.outUrl || own.photo.url : course.photo_url || null;
  return {
    no: listing?.media_course_id ?? null,
    title: text(f[TITLE_KEY[media]]) || preview(media, course, dishes, drink, listing).find((x) => x.key === TITLE_KEY[media]).value,
    photo: url, // 台帳の写真（切り抜き済みか、真ん中で切り抜いて見せる）
    nowPhoto: /^https:\/\//.test(f.__photo ?? "") ? f.__photo : null, // 媒体に今出ている写真
    order: /^\d+$/.test(f.__order ?? "") ? Number(f.__order) : null,
    badges: list(f.__badges), tags: list(f.__tags), listed: now ? now.listed : null, readAt: now?.read_at ?? null,
  };
}
// 同じコースの内容の一覧（古い順）
export const termsOf = (family, today) => [...family].sort((a, b) => since(a).localeCompare(since(b))).map((c) => ({
  id: c.id, apply_from: c.apply_from ?? null, apply_to: c.apply_to ?? null, price_in: c.price_in, prefix: c.prefix,
  status: c.status, version: c.version, phase: phaseOf(c, today),
}));
// 「入れ終わった」にできない理由（無ければ空）
// 直す所。now（媒体の今の値）があれば、今と同じままの欄では止めない（媒体がもう受け付けている物なので）
export function blockers(items, now = Object()) {
  if (now) items = items.filter((x) => !(Object.hasOwn(now, x.key) && sameText(x.value, now[x.key])));
  return [
    ...items.flatMap((x) => x.problems),
    ...items.filter((x) => x.required && !x.value).map((x) => `${x.label}が空です`),
  ];
}

// ---- 点検（保存は止めない）----
const SAME = [["参鶏湯", "サムゲタン", "サンゲタン"], ["焼き鳥", "焼鳥", "やきとり", "ヤキトリ"]];
const DRINK_WORD = /酒|ビール|ワイン|サワー|ハイボール|焼酎|ドリンク|カクテル|飲み放題/;
const norm = (s) => SAME.reduce((t, g) => g.slice(1).reduce((u, w) => u.split(w).join(g[0]), t), String(s ?? "").normalize("NFKC"));
const words = (s) => String(s ?? "").split(/[、,]/).map((x) => x.trim()).filter((x) => x.length >= 2);

// brands: 同じ法人の看板 [{id, store_id, customer_area, review_menu}] ／ today: 日本の今日 "YYYY-MM-DD"
// hasNext: これから始まる内容があるか（分からないときは undefined）
export function warnings(course, dishes, overrides, brands, today, { hasNext } = {}) {
  const out = [], o = Object.values(overrides ?? {}).filter((v) => typeof v === "string");
  const body = [course.prefix, course.headline, course.description, course.dishes_note, course.top_note, course.caution, ...o].map(text).join("\n");
  // ① 料理の数と品数
  if (!dishes.length && !course.drink_plan_id) out.push("料理が1つも入っていません");
  const counts = [...body.normalize("NFKC").matchAll(/全(\d+)品/g)].map((m) => Number(m[1]));
  if (typeof overrides?.food_count === "string") counts.push(Number(overrides.food_count));
  for (const n of new Set(counts)) if (dishes.length && n !== dishes.length) out.push(`料理は${dishes.length}品ですが、${n}品と書いてあるところがあります`);
  // ② ほかの店の場所の言い方
  const mine = brands.filter((b) => b.store_id === course.store_id);
  const own = new Set(mine.flatMap((b) => words(b.customer_area)));
  let area = [course.description, course.caution, overrides?.description, overrides?.precaution].map(text).join("\n");
  for (const w of [...own].sort((a, b) => b.length - a.length)) area = area.split(w).join("　");
  const hits = [...new Set(brands.filter((b) => b.store_id !== course.store_id).flatMap((b) => words(b.customer_area)))].filter((w) => !own.has(w) && area.includes(w));
  if (hits.length) out.push(`説明か注意事項に、ほかのお店の場所の言葉があります: ${hits.join("、")}`);
  // ③ 説明にある料理が、料理一覧に無い
  const menu = (mine.some((b) => b.id === course.brand_id) ? mine.filter((b) => b.id === course.brand_id) : mine).flatMap((b) => b.review_menu ?? []);
  const desc = norm([course.description, overrides?.description].map(text).join("\n")), list = norm(dishes.map((x) => `${x.name} ${x.note ?? ""}`).join("\n"));
  for (const w of new Set(menu.map(norm))) if (!DRINK_WORD.test(w) && desc.includes(w) && !list.includes(w)) out.push(`説明に「${w}」がありますが、料理の一覧にありません`);
  // ④ 値段
  if (!(course.price_in >= 100)) out.push("税込の値段が空か、100円未満です");
  // ⑤ 本文の「税込◯円」（「+◯円」は別料金なので見ない）
  for (const m of body.normalize("NFKC").matchAll(/(\+?)\s*税込\s*:?\s*([\d,]+)\s*円/g)) {
    const n = Number(m[2].replace(/,/g, ""));
    if (!m[1] && course.price_in >= 100 && n !== course.price_in && n !== course.list_price_in) out.push(`本文の「税込${n}円」が、売価の${course.price_in}円と違います`);
  }
  // ⑥ 終わりの日
  if (course.ends_on && course.ends_on < today) out.push("掲載の終わりの日が過ぎています");
  // ⑦ 季節の言葉
  const month = Number((course.apply_from > today ? course.apply_from : today).slice(5, 7)); // これからの内容は、始まる日で見る
  if (month <= 10 && body.includes("忘年会")) out.push("いまの時期に「忘年会」が使われています");
  if (month >= 3 && month <= 11 && body.includes("新年会")) out.push("いまの時期に「新年会」が使われています");
  // ⑧ 年末に、年明けの内容が無い
  const ended = course.status === "ended" || (course.apply_to && course.apply_to < today);
  if (hasNext === false && !ended && !(course.apply_from > today) && today.slice(5) >= "12-15" && body.includes("忘年会")) out.push("年明けの内容が、まだ作られていません");
  return [...new Set(out)];
}

// 媒体ごとの言い換えの中も点検する。媒体で違う項目名は、点検の項目名にそろえる
const ALIAS = { courseCopy: "description", COURSE_EXP: "description", courseCondition: "precaution", courseItemQty: "food_count", COURSE_ITEM_COUNT: "food_count", appeal_point: "description", notes: "precaution" };
const MEDIA_WORDS = { tabelog: "食べログ", hotpepper: "ホットペッパー", gnavi: "ぐるなび", retty: "Retty" };
export function allWarnings(course, dishes, listings, brands, today, family) {
  const hasNext = family && family.some((k) => k.id !== course.id && k.status !== "ended" && k.apply_from > today);
  const sets = [{}, ...listings.map((l) => ({
    ...Object.fromEntries(Object.entries(l.overrides ?? {}).map(([k, v]) => [ALIAS[k] ?? (k.startsWith("NOTICE") ? "precaution" : k), v])),
    title_prefix: l.title_prefix ?? "", extra_text: l.extra_text ?? "",
  }))];
  const out = sets.flatMap((o) => warnings(course, dishes, o, brands, today, { hasNext }));
  // その媒体だけの文に、別の媒体の名前
  for (const l of listings) {
    if (l.enabled === false) continue;
    const own = [l.title_prefix, l.extra_text, ...Object.values(l.overrides ?? {})].map(text).join("\n");
    for (const [media, word] of Object.entries(MEDIA_WORDS)) if (media !== l.media && own.includes(word)) out.push(`${MEDIA_WORDS[l.media]}の欄に「${word}」の名前が入っています`);
  }
  return [...new Set(out)];
}

// ---- 食べログの今の値 ----
export const TABELOG_WRITABLE = ["title", "real_price", "catalog_price", "food_count", "description", "content", "precaution", "owner_question1"];
const NUM_KEYS = ["real_price", "catalog_price", "food_count", "min_member", "max_member"];
// 行末の空白と、改行の数の違いは同じとみなす
const loose = (v) => text(v).replace(/[ \t\u3000]+$/gm, "").replace(/\n+/g, "\n").trim();
export const sameText = (a, b) => loose(a) === loose(b);
const numText = (v) => text(v).replace(/[,，]/g, "");
const dateText = (v) => {
  const m = text(v).match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
};
// ラジオは、選ばれている値と、その横の言葉（あれば）で見る
const radioOn = (fields, key) => {
  const label = text(fields[key + "__label"]);
  if (label) return !/しない|不可|なし|いいえ|非対応/.test(label);
  return ["1", "true", "on"].includes(text(fields[key]));
};
// 読んだ値を、preview と同じ項目の名前と書き方にする。読めなかった項目は入れない
export function tabelogValues(fields, listed) {
  const out = {};
  for (const k of TABELOG_WRITABLE) if (fields[k] !== undefined) out[k] = NUM_KEYS.includes(k) ? numText(fields[k]) : text(fields[k]);
  if (fields.freedrink_flag !== undefined) out.freedrink_flag = radioOn(fields, "freedrink_flag") ? "あり" : "なし";
  if (fields.yoyaku_accept_flag !== undefined) out.yoyaku_accept_flag = yesNo(radioOn(fields, "yoyaku_accept_flag"));
  out.select_display_status = listed ? "掲載する" : "掲載しない";
  for (const k of ["published_on", "expired_on"]) if (fields[k] !== undefined) out[k] = dateText(fields[k]);
  const noMember = text(fields.member_set) === "0"; // 画面に見えている数字は見本
  for (const k of ["min_member", "max_member"]) if (fields[k] !== undefined || noMember) out[k] = noMember ? "" : numText(fields[k]);
  return out;
}

const DRINK_MARK = /[＜<【]飲み放題内容[＞>】]/;
function drinkMinutes(s) {
  const t = String(s).normalize("NFKC");
  const hits = [...t.matchAll(/(\d+(?:\.\d+)?)\s*(時間|分|[Hh])/g)].map((m) => ({ n: Math.round(Number(m[1]) * (m[2] === "分" ? 1 : 60)), near: /^\s*(制)?\s*飲(み)?放/.test(t.slice(m.index + m[0].length)) }));
  const hit = hits.find((x) => x.near) ?? hits[0];
  return hit && hit.n >= 1 && hit.n <= 600 ? hit.n : null;
}
// 【忘年会に◎】【宴会に最適】【忘年会に◎3時間飲み放題付】のような、コースの名前ではない飾り
const DECO = /^(?:[☆★◎♪\s]|(?:忘|新)年会|歓?送?迎?会|歓送迎会|宴会|女子会|に|は|も|◎|最適|おすすめ|オススメ|限定|生ビール付き?|[0-9０-９.]+(?:時間|分|[HhＨ])飲み放題(?:付き?)?|[・&＆])+$/;
function splitTitle(title) {
  let t = text(title);
  // 飾りだけの【】は、先に外す。外すと名前が無くなるときは、そのまま
  const first = t.match(/^[^【]*【([^】]*)】/);
  if (first && DECO.test(first[1])) {
    const rest = t.slice(first[0].length).trim(), said = rest.match(/^([^\s◆☆★♪【】\/／]{1,10}コース)(?=[◆☆★♪【\/／\s]|$)/);
    if (said) return { prefix: first[0].trim().slice(0, 60), name: said[1], headline: rest.slice(said[0].length).replace(/^[◆☆★♪\/／\s]+/, "").split("【")[0].trim() };
    if (/【[^】]+】/.test(rest)) t = rest;
    else if (/飲み放題/.test(rest) && !/[◆\/／][^◆\/／]*?(?:コース|[0-9０-９,，]+円)/.test(rest)) return { prefix: first[0].trim().slice(0, 60), name: rest.split(/⇒|→|◆|[〈(（]/)[0].replace(/\s*[0-9０-９,，]+円.*$/, "").trim() || rest, headline: "" };
  }
  const open = t.indexOf("【"), close = open < 0 ? -1 : t.indexOf("】", open);
  const bracket = close > open ? t.slice(open + 1, close) : "";
  const named = bracket.match(/[＜<]([^＞>]+)[＞>]/) ?? t.match(/[＜<]([^＞>]+)[＞>]/);
  const after = close > open ? t.slice(close + 1) : "";
  // 「/御田コース/5480円」「◆小紫5,980円」の形
  const tail = named || /コース/.test(bracket) ? null : t.match(/[◆\/／]\s*([^\s◆\/／0-9０-９全]{1,10}?)(コース)?(?=\s*(?:全?[0-9０-９]|[\/／]))/);
  const plain = (x) => x.split(/⇒|→|[〈(（]|[0-9０-９,，]+円/)[0].trim(); // 値段や（）の前まで
  let name = named ? named[1] : tail ? `${tail[1]}コース` : bracket;
  if (!named && !tail) name = name.replace(/\s*[+＋]\s*[0-9０-９.]+(?:時間|分|[HhＨ])?飲み放題.*$/, ""); // 「定番コース+3時間飲み放題付き」
  if (!named && !tail && /^[0-9０-９]+(時間|分)$/.test(bracket)) name = after.split(/[◆♪☆★]/)[0].trim() || bracket; // 【120分】単品飲み放題◆…
  // 【期間限定】【2時間飲み放題】のような飾りだけのときは、その後ろの言葉
  if (!named && !tail && !/コース|プラン/.test(bracket) && /(限定|おすすめ|オススメ|人気|^\d+(時間|分)飲み放題)$/.test(bracket)) name = plain(after) || bracket;
  if (!name) name = (t.match(/[0-9０-９]+(?:分|時間)飲み放題/) ?? [t])[0];
  return {
    prefix: open > 0 ? t.slice(0, open).trim() : "",
    name: name.trim(),
    headline: named ? bracket.replace(/[＜<][^＞>]+[＞>]/, "").trim() : "",
  };
}
function splitFood(part) {
  const top = [], dishes = [], after = [];
  const lines = text(part).split("\n");
  // ◆●■ が1つでもあれば、それだけを料理とみなす（「・」は案内の文にも使われるため）
  // 「◆食べ放題メニュー◆」のような見出しと、「◆+550円で」のような案内は、料理ではない
  // 「■別途お通し代金+1人2品オーダー制になります」も料理ではない
  const strong = /^\s*[◆●■](?!.*[◆●■]\s*$)(?!\s*[+＋])(?!.*(?:お通し代|オーダー制))/, numbered = /^\s*[0-9０-９]{1,2}[.．]\s*(?=[^\s0-9０-９])/;
  // 「1. 季節の前菜」と番号が3つ以上並ぶときは、それが料理（下の「◎…」は、その料理の説明）
  const mark = lines.some((l) => strong.test(l)) ? strong : lines.filter((l) => numbered.test(l)).length >= 3 ? numbered : /^\s*・/;
  const last = lines.reduce((a, l, i) => mark.test(l) ? i : a, -1);
  if (last < 0) return { top: text(part), dishes, after: "" };
  let noteOk = false;
  lines.forEach((line, i) => {
    const l = line.trim();
    if (mark.test(line)) { dishes.push({ name: (mark === numbered ? l.replace(numbered, "") : l.slice(1)).trim(), note: "" }); noteOk = true; return; }
    if (noteOk && mark === numbered && /^◎/.test(l)) { dishes[dishes.length - 1].note = l.slice(1).trim(); noteOk = false; return; }
    if (noteOk && /^[+＋]/.test(l)) { dishes[dishes.length - 1].note = l; noteOk = false; return; }
    noteOk = false;
    if (!dishes.length) top.push(line);
    else if (i > last || l) after.push(line);
  });
  return { top: text(top.join("\n")), dishes: dishes.filter((d) => d.name), after: text(after.join("\n")) };
}
// 食べログの値を、台帳の形にする。plans は同じ法人の飲み放題
// drink は { id }（今ある物）か { id: null, name, minutes, body }（新しく作る案）か null
export function parseTabelog(fields, listed = true, plans = Array(0)) {
  const v = tabelogValues(fields, listed);
  const [food, ...rest] = text(fields.content).split(DRINK_MARK);
  const body = text(rest.join("＜飲み放題内容＞"));
  const { top, dishes, after } = splitFood(food);
  let drink = null;
  if (body) {
    const found = drinkMinutes(fields.title) ?? drinkMinutes(body), minutes = found ?? 120;
    const hit = plans.find((d) => d.minutes === minutes && sameText(d.body, body));
    drink = hit ? { id: hit.id, name: hit.name, minutes, body: hit.body }
      : { id: null, name: found ? `${drinkTime(minutes)}飲み放題` : "飲み放題（時間を確かめてください）", minutes, body: body.slice(0, 2000) };
  }
  const { prefix, name, headline } = splitTitle(fields.title);
  const int = (s, min, max) => /^\d+$/.test(s ?? "") && Number(s) >= min && Number(s) <= max ? Number(s) : null;
  const cut = (s, n) => text(s).slice(0, n);
  return {
    course: {
      name: cut(name, 60) || "名前の無いコース", headline: cut(headline, 100), prefix: cut(prefix, 60),
      price_in: int(v.real_price, 0, 1_000_000), list_price_in: int(v.catalog_price, 0, 1_000_000),
      description: cut(fields.description, 2000), top_note: cut(top, 1000), dishes_note: cut(after, 1000),
      caution: cut(fields.precaution, 1000), question: cut(fields.owner_question1, 500),
      net_reservation: v.yoyaku_accept_flag !== "受け付けない",
      min_people: int(v.min_member, 1, 500), max_people: int(v.max_member, 1, 500),
      starts_on: v.published_on || null, ends_on: v.expired_on || null,
      status: listed ? "active" : "ended",
    },
    dishes: dishes.slice(0, 60).map((d) => ({ name: cut(d.name, 100) || "料理", note: cut(d.note, 200) })),
    drink,
  };
}
// 台帳から組み立て直して、媒体と違う欄は「その媒体だけの言い換え」として元の文を残す
// listing は、その媒体だけの言葉（頭に付ける言葉・足す文）があるとき
export function mediaOverrides(media, course, dishes, drink, fields, listed, listing = null) {
  const now = MEDIA_OPS[media].values(fields, listed), out = {};
  const base = listing ? { title_prefix: listing.title_prefix, extra_text: listing.extra_text } : null;
  for (const it of preview(media, course, dishes, drink, base)) {
    if (it.key in now && !sameText(it.value, now[it.key])) out[it.key] = now[it.key];
  }
  return out;
}
export const tabelogOverrides = (course, dishes, drink, fields, listed) => mediaOverrides("tabelog", course, dishes, drink, fields, listed);

// ---- ぐるなびの今の値 ----
const GNAVI_WRITE = /^(COURSE_NAME|COURSE_EXP|COURSE_ALL_EAT_CONTENT|COURSE_BASE_PRICE_TAX_IN|COURSE_DISCOUNT_PRICE_TAX_IN|minPeople|maxPeople|MENUNOTE|NOTICE\d\d)$/; // 飲み物の欄は、画面に名前が無いので書かない
const GNAVI_TEXT = ["COURSE_NAME", "COURSE_EXP", "COURSE_ALL_EAT_CONTENT", "MENUNOTE"];
const GNAVI_NUM = ["COURSE_BASE_PRICE_TAX_IN", "COURSE_DISCOUNT_PRICE_TAX_IN", "minPeople", "maxPeople", "COURSE_OFFER_TIME", "COURSE_ITEM_COUNT", "COURSE_ALL_DRINK_TIME", "COURSE_ALL_DRINK_TIME_LO"];
// 読んだ値を、preview と同じ項目の名前と書き方にする。読めなかった項目は入れない
export function gnaviValues(fields) {
  const out = {};
  for (const k of GNAVI_TEXT) if (fields[k] !== undefined) out[k] = text(fields[k]);
  for (const k of GNAVI_NUM) if (fields[k] !== undefined) out[k] = numText(fields[k]);
  for (const k of ["periodStart", "periodEnd"]) if (fields[k] !== undefined) out[k] = dateText(fields[k]);
  for (const k of Object.keys(fields).sort()) {
    if (/^(NOTICE\d\d|drink\d\d_body)$/.test(k)) out[k] = text(fields[k]);
    // 分類は番号で入っているので、横の言葉が読めたときだけ
    else if (/^drink\d\d_kind$/.test(k) && text(fields[k + "__label"])) out[k] = text(fields[k + "__label"]);
  }
  return out;
}
// ぐるなびの値を、台帳の形にする（料理と飲み放題の分け方は、食べログと同じ部品）
export function parseGnavi(fields, listed = true, plans = Array(0)) {
  const v = gnaviValues(fields);
  const int = (s, min, max) => /^\d+$/.test(s ?? "") && Number(s) >= min && Number(s) <= max ? Number(s) : null;
  const cut = (s, n) => text(s).slice(0, n);
  const { prefix, name, headline } = splitTitle(v.COURSE_NAME);
  const { top, dishes, after } = splitFood(v.COURSE_ALL_EAT_CONTENT ?? "");
  const boxes = Object.keys(v).filter((k) => /^drink\d\d_body$/.test(k) && v[k]).map((k) => {
    const n = k.slice(5, 7), kind = v[`drink${n}_kind`];
    return `【${kind ? kind.replace(/^その他：/, "") : "飲み物" + Number(n)}】\n${v[k]}`;
  });
  const time = int(v.COURSE_ALL_DRINK_TIME, 1, 600);
  let drink = null;
  if (boxes.length || time) {
    const body = [v.MENUNOTE, ...boxes].filter(Boolean).join("\n"), found = time ?? drinkMinutes(v.COURSE_NAME ?? ""), minutes = found ?? 120;
    const hit = plans.find((d) => d.minutes === minutes && sameText(d.body, body));
    drink = hit ? { id: hit.id, name: hit.name, minutes, body: hit.body }
      : { id: null, name: found ? `${drinkTime(minutes)}飲み放題` : "飲み放題（時間を確かめてください）", minutes, body: body.slice(0, 2000), last_order_minutes: int(v.COURSE_ALL_DRINK_TIME_LO, 0, 600) };
  }
  const base = int(v.COURSE_BASE_PRICE_TAX_IN, 0, 1_000_000), off = int(v.COURSE_DISCOUNT_PRICE_TAX_IN, 0, 1_000_000);
  const stay = int(v.COURSE_OFFER_TIME, 60, 210);
  return {
    course: {
      name: cut(name, 60) || "名前の無いコース", headline: cut(headline, 100), prefix: cut(prefix, 60),
      price_in: off ?? base, list_price_in: off === null ? null : base,
      description: cut(v.COURSE_EXP, 2000), top_note: cut(top, 1000), dishes_note: cut(after, 1000),
      caution: cut(Object.keys(v).filter((k) => k.startsWith("NOTICE")).map((k) => v[k]).filter(Boolean).join("\n"), 1000), question: "",
      net_reservation: true, min_people: int(v.minPeople, 1, 500), max_people: int(v.maxPeople, 1, 500),
      stay_minutes: stay !== null && stay % 30 === 0 ? stay : null,
      starts_on: v.periodStart || null, ends_on: v.periodEnd || null,
      status: listed ? "active" : "ended",
    },
    dishes: dishes.slice(0, 60).map((d) => ({ name: cut(d.name, 100) || "料理", note: cut(d.note, 200) })),
    drink,
  };
}
// ---- ホットペッパーの今の値（料金は、お店のパソコンの側で税込みにそろえてある）----
const HOTPEPPER_WRITE = /^(courseName|courseCopy|coursePrice|coursePriceNote|courseItemQty|courseMenuDetail|courseCondition|freeDrinkCatch|minNumber|maxNumber|freeDrink\d\d_(kind|body))$/;
const HOTPEPPER_NUM = ["coursePrice", "courseItemQty", "keepMinutes", "minNumber", "maxNumber"];
export function hotpepperValues(fields) {
  const out = {};
  for (const k of ["courseName", "courseCopy", "coursePriceNote", "courseMenuDetail", "courseCondition", "freeDrinkCatch"]) if (fields[k] !== undefined) out[k] = text(fields[k]);
  for (const k of HOTPEPPER_NUM) if (fields[k] !== undefined) out[k] = numText(fields[k]);
  for (const k of ["receiptStart", "receiptEnd"]) if (fields[k] !== undefined) out[k] = dateText(fields[k]);
  if (fields.netReserveCheck !== undefined) out.netReserveCheck = yesNo(!!text(fields.netReserveCheck));
  for (const k of Object.keys(fields).sort()) if (/^freeDrink\d\d_(kind|body)$/.test(k)) out[k] = text(fields[k]);
  return out;
}
export function parseHotpepper(fields, listed = true, plans = Array(0)) {
  const v = hotpepperValues(fields);
  const int = (s, min, max) => /^\d+$/.test(s ?? "") && Number(s) >= min && Number(s) <= max ? Number(s) : null;
  const cut = (s, n) => text(s).slice(0, n);
  const { prefix, name, headline } = splitTitle(v.courseName);
  const { top, dishes, after } = splitFood(v.courseMenuDetail ?? "");
  const boxes = Object.keys(v).filter((k) => /^freeDrink\d\d_kind$/.test(k) && (v[k] || v[k.replace("kind", "body")])).map((k) => [v[k], v[k.replace("kind", "body")]].filter(Boolean).join("\n"));
  let drink = null;
  if (boxes.length) {
    const body = [v.freeDrinkCatch, ...boxes].filter(Boolean).join("\n"), found = drinkMinutes(v.courseName ?? ""), minutes = found ?? 120;
    const hit = plans.find((d) => d.minutes === minutes && sameText(d.body, body));
    drink = hit ? { id: hit.id, name: hit.name, minutes, body: hit.body }
      : { id: null, name: found ? `${drinkTime(minutes)}飲み放題` : "飲み放題（時間を確かめてください）", minutes, body: body.slice(0, 2000) };
  }
  const stay = int(v.keepMinutes, 60, 210);
  return {
    course: {
      name: cut(name, 60) || "名前の無いコース", headline: cut(headline, 100), prefix: cut(prefix, 60),
      price_in: int(v.coursePrice, 0, 1_000_000), list_price_in: null,
      description: cut(v.courseCopy, 2000), top_note: cut(top, 1000), dishes_note: cut(after, 1000),
      caution: cut(v.courseCondition, 1000), question: "", net_reservation: v.netReserveCheck !== "受け付けない",
      min_people: int(v.minNumber, 1, 500), max_people: int(v.maxNumber, 1, 500), stay_minutes: stay !== null && stay % 30 === 0 ? stay : null,
      starts_on: v.receiptStart || null, ends_on: v.receiptEnd || null, status: listed ? "active" : "ended",
    },
    dishes: dishes.slice(0, 60).map((d) => ({ name: cut(d.name, 100) || "料理", note: cut(d.note, 200) })),
    drink,
  };
}
// ---- Retty の今の値 ----
export function rettyValues(fields, listed) {
  const out = {};
  for (const k of ["course_name", "appeal_point", "contents", "notes"]) if (fields[k] !== undefined) out[k] = text(fields[k]);
  for (const k of ["price", "original_price", "reserve_minimum_time", "persons_min", "persons_max"]) if (fields[k] !== undefined) out[k] = numText(fields[k]);
  for (const k of ["publish_from", "publish_to"]) if (fields[k] !== undefined) out[k] = dateText(fields[k]);
  if (fields.all_you_can_drink !== undefined) out.all_you_can_drink = radioOn(fields, "all_you_can_drink") ? "あり" : "なし";
  if (fields.web_entry !== undefined) out.web_entry = yesNo(radioOn(fields, "web_entry"));
  return out;
}
export function parseRetty(fields, listed = true, plans = Array(0)) {
  const v = rettyValues(fields, listed), hours = Number(v.reserve_minimum_time);
  // 料理と飲み放題の分け方は、食べログと同じ
  const p = parseTabelog({
    title: v.course_name, content: v.contents, description: v.appeal_point, precaution: v.notes, owner_question1: "",
    real_price: v.price, catalog_price: v.original_price, min_member: v.persons_min, max_member: v.persons_max, published_on: v.publish_from, expired_on: v.publish_to,
  }, listed, plans);
  const stay_minutes = hours >= 1 && hours <= 3.5 && Number.isInteger(hours * 2) ? hours * 60 : null;
  return { ...p, course: { ...p.course, net_reservation: v.web_entry !== "受け付けない", stay_minutes } };
}
const RETTY_WRITABLE = ["course_name", "price", "original_price", "appeal_point", "contents", "notes"]; // お店のパソコンの lib/media/retty.js の writable と同じ
// 読み書きできる媒体ごとの違い
export const MEDIA_OPS = {
  tabelog: { values: tabelogValues, parse: parseTabelog, writable: (k) => TABELOG_WRITABLE.includes(k), titleKey: "title" },
  gnavi: { values: gnaviValues, parse: parseGnavi, writable: (k) => GNAVI_WRITE.test(k), titleKey: "COURSE_NAME" },
  hotpepper: { values: hotpepperValues, parse: parseHotpepper, writable: (k) => HOTPEPPER_WRITE.test(k), titleKey: "courseName" },
  retty: { values: rettyValues, parse: parseRetty, writable: (k) => RETTY_WRITABLE.includes(k), titleKey: "course_name" },
};
// コース名を比べるとき（空白と全角半角の違いは無視）
export const nameKey = (s) => String(s ?? "").normalize("NFKC").replace(/\s+/g, "");

// ---- 媒体のコースと、台帳のコースの結び付け ----
const pairs = (s) => { const t = String(s ?? "").normalize("NFKC").replace(/[\s・、。＋+◆☆★◎♪\/【】<>()「」『』]/g, ""), m = new Map(); for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
// 2つの文がどれだけ同じか（0〜1）
export function alike(a, b) {
  const x = pairs(a), y = pairs(b), n = [...x.values(), ...y.values()].reduce((p, q) => p + q, 0);
  if (!n) return 0;
  let same = 0; for (const [k, v] of x) same += Math.min(v, y.get(k) ?? 0);
  return 2 * same / n;
}
const soft = (s) => nameKey(s).replace(/王道の?|生ビール付き?|付き?(?=[+＋]|$)/g, "");
const NAME_NEAR = 0.7;
// rows: [{ no, listed, p }]（p = MEDIA_OPS.parse の返り値）／ ledger: [{ id, name, price_in, list_price_in, caution, dishes:[{name}] }]
// 返すのは no → { id, exact, price }（台帳の1つに、媒体の1つだけ）と、同じ名前の2本目 no → id
export function matchCourses(rows, ledger) {
  const all = [];
  for (const r of rows) for (const k of ledger) {
    const c = r.p.course, exact = nameKey(c.name) === nameKey(k.name), price = c.price_in !== null && c.price_in === k.price_in;
    const near = !exact && alike(soft(c.name), soft(k.name)) >= NAME_NEAR;
    if (!exact && !near) continue;
    const words = (xs) => xs.map((d) => d.name).join("\n");
    all.push({ no: r.no, id: k.id, exact, price, ok: exact || price, score: (exact ? 3 : 1) + (price ? 3 : 0) + (r.listed ? 2 : 0) + 2 * alike(words(r.p.dishes), words(k.dishes)) + alike(c.caution, k.caution) + ((c.list_price_in ?? null) === (k.list_price_in ?? null) ? 0.5 : 0) });
  }
  const link = new Map(), taken = new Set();
  for (const x of all.filter((x) => x.ok).sort((a, b) => b.score - a.score || String(a.no).localeCompare(String(b.no), "en", { numeric: true }))) {
    if (link.has(x.no) || taken.has(x.id)) continue;
    link.set(x.no, { id: x.id, exact: x.exact, price: x.price }); taken.add(x.id);
  }
  const twin = new Map();
  for (const x of all.sort((a, b) => b.score - a.score)) if (!link.has(x.no) && !twin.has(x.no) && taken.has(x.id)) twin.set(x.no, x.id);
  return { link, twin };
}
const MEDIA_ORDER = ["tabelog", "gnavi", "hotpepper", "retty"];
// 全部のお店の「まとめて結ぶ」の案。units: [{ key, ledger, accounts:[{ id, media, taken:[結び済みの台帳のid], rows:[{ no, listed, title, done, p }] }] }]
// 1つ目の媒体で新しく作るコースに、次の媒体の同じコースを結べるよう、「new:アカウント:番号」を台帳にあるものとして続ける
export function linkPlan(units) {
  return units.map((u) => {
    const ledger = u.ledger.map((k) => ({ ...k })), accounts = [];
    for (const a of [...u.accounts].sort((x, y) => MEDIA_ORDER.indexOf(x.media) - MEDIA_ORDER.indexOf(y.media))) {
      const open = a.rows.filter((r) => !r.done), free = ledger.filter((k) => !a.taken.includes(k.id));
      const { link, twin } = matchCourses(open, free), had = matchCourses(open, ledger.filter((k) => a.taken.includes(k.id)));
      const rows = open.map((r) => {
        const c = r.p.course, hit = link.get(r.no), second = twin.get(r.no) ?? had.link.get(r.no)?.id ?? had.twin.get(r.no);
        const base = { no: r.no, title: r.title, name: c.name, price: c.price_in, dishes: r.p.dishes.length, listed: r.listed };
        const to = hit && ledger.find((k) => k.id === hit.id);
        if (hit) return { ...base, kind: r.listed ? "link" : "off", to: hit.id, toName: to.name, toPrice: to.price_in, priceDiff: c.price_in !== to.price_in };
        if (!r.listed) return { ...base, kind: "off", to: null };
        if (second) { const k = ledger.find((z) => z.id === second); return { ...base, kind: "twin", to: null, toName: k.name, toPrice: k.price_in }; }
        // 料理の提供がある物だけがコース。飲み放題だけの物は、内容の欄に飲み物が並んでいても入れない
        if (!r.p.dishes.length || (/飲み放題/.test(c.name) && !/食べ|コース|鍋|焼|料理/.test(c.name))) return { ...base, kind: "nofood", to: null };
        return { ...base, kind: "new", to: null };
      });
      // 同じ名前の物が2本あり、どちらも台帳に無いときは、1本目だけを作る
      const seen = new Map();
      for (const r of rows) if (r.kind === "new") {
        const same = seen.get(nameKey(r.name));
        if (same) Object.assign(r, { kind: "twin", toName: same.name, toPrice: same.price }); else seen.set(nameKey(r.name), r);
      }
      for (const r of rows) if (r.kind === "new") { const p = open.find((z) => z.no === r.no).p; ledger.push({ id: `new:${a.id}:${r.no}`, name: r.name, price_in: r.price, list_price_in: p.course.list_price_in, caution: p.course.caution, dishes: p.dishes, fresh: true }); }
      accounts.push({ id: a.id, media: a.media, done: a.rows.length - open.length, read: a.rows.length > 0, rows, options: free.map((k) => ({ id: k.id, name: k.name, price: k.price_in })) });
    }
    // 新しく作るコースのうち、もう読んである媒体に相手が見つからなかった物は、その媒体には「出さない」にする
    for (const a of accounts) for (const r of a.rows) if (r.kind === "new") r.off = accounts.filter((z) => z !== a && z.read && !z.rows.some((x) => x.to === `new:${a.id}:${r.no}`)).map((z) => z.media);
    return { key: u.key, accounts };
  });
}

// ---- お店（看板）ごとの、載せている媒体 ----
// marks = 人が決めた物 [{ storeId, brandId, media, used }]／accounts = つないだ看板 [{ storeId, brandId, media, listed, read }]／creds = ID の登録 [{ storeId, brandId, media }]／spend = 最近の広告費 [{ storeId, brandId|undefined, media }]（brandId が undefined = どの看板か書いていない）
// state: on = 載っている／zero = つないだが掲載が0／wait = 載せているはずだが、まだつないでいない／off = 載せていない（by: person = 人が決めた、guess = 手がかりが無い）
export function mediaUse(stores, { marks, accounts, creds, spend }) {
  const out = [];
  for (const s of stores) for (const b of s.brands.length ? s.brands : [{ id: null, name: "" }]) for (const m of LOGIN_MEDIA) {
    const here = (x) => x.storeId === s.id && x.media === m.key && (x.brandId ?? null) === b.id, base = { storeId: s.id, brandId: b.id, media: m.key };
    const mark = marks.find(here), a = accounts.find(here);
    // つないであれば、「載せていない」と決めてあっても載せている
    if (a) { out.push({ ...base, state: !a.read ? "wait" : a.listed ? "on" : "zero", linked: true, listed: a.listed }); continue; }
    if (mark) { out.push({ ...base, state: mark.used ? "wait" : "off", by: "person" }); continue; }
    if (creds.some(here)) { out.push({ ...base, state: "wait", by: "id" }); continue; }
    const other = accounts.some((x) => x.storeId === s.id && x.media === m.key) || creds.some((x) => x.storeId === s.id && x.media === m.key);
    const paid = spend.some((x) => x.storeId === s.id && x.media === m.key && (x.brandId === undefined ? !other : x.brandId === b.id));
    out.push({ ...base, state: paid ? "wait" : "off", by: paid ? "cost" : "guess" });
  }
  return out;
}

// ---- 媒体で直接変わったこと（最後に入れた・取り込んだときの記録と、媒体から読んだ今の値を比べる）----
// changed = 直されている／stopped = 掲載が止まっている／gone = コースが無くなった／back = 出していないはずなのに載っている
// row: 読んだ今の値（無ければ null）、readAt: その看板を読んだ日時。記録より前に読んだ値では、何も言わない
export function outsideOf(media, items, listing, row, readAt) {
  const time = (v) => Date.parse(v ?? "") || 0;
  if (!listing?.media_course_id) return null;
  if (!listing.published_snapshot || listing.removed_at) return row?.listed && listing.removed_at && time(row.read_at) > time(listing.removed_at) ? { kind: "back", items: [] } : null;
  if (listing.enabled === false || time(row?.read_at ?? readAt) <= time(listing.published_at)) return null;
  if (!row) return { kind: "gone", items: [] };
  if (!row.listed) return { kind: "stopped", items: [] };
  const now = MEDIA_OPS[media].values(row.fields, row.listed), was = listing.published_snapshot;
  const xs = items.filter((i) => Object.hasOwn(now, i.key) && Object.hasOwn(was, i.key) && !sameText(was[i.key], now[i.key]))
    .map((i) => ({ key: i.key, label: i.label, was: text(was[i.key]), now: now[i.key], ledger: text(i.value) }));
  return xs.length ? { kind: "changed", items: xs } : null;
}
// 媒体の直しを、台帳の元の内容（全部の媒体のもと）に入れる形にする。元の1〜3欄を変えるだけで媒体と同じになる項目だけ
const BASE_FIELDS = [["price_in"], ["list_price_in"], ["description"], ["caution"], ["question"], ["min_people"], ["max_people"], ["name"], ["headline"], ["prefix"], ["top_note"], ["dishes_note"], ["name", "headline", "prefix"]];
export function baseFix(media, course, dishes, drink, listing, row, keys) {
  const now = MEDIA_OPS[media].values(row.fields, row.listed), read = MEDIA_OPS[media].parse(row.fields, row.listed, []).course;
  const bare = { ...(listing ?? {}), overrides: Object.fromEntries(Object.entries(listing?.overrides ?? {}).filter(([k]) => !keys.includes(k))) };
  const fits = (patch) => { const xs = preview(media, { ...course, ...patch }, dishes, drink, bare); return keys.filter((k) => sameText(xs.find((i) => i.key === k)?.value, now[k])); };
  let fields = {};
  for (const k of keys) {
    if (fits(fields).includes(k)) continue;
    for (const fs of BASE_FIELDS) {
      const patch = { ...fields, ...Object.fromEntries(fs.filter((f) => read[f] !== null && read[f] !== undefined).map((f) => [f, read[f]])) };
      if (fits(patch).includes(k)) { fields = patch; break; }
    }
  }
  return { fields, keys: fits(fields) };
}
// お店ごとの知らせ（サーバーと見本で同じものを使う）。accounts は DB の列の名前（id, media, store_id, brand_id, hidden_nos）
export function outsideView(courses, accounts, { rowsOf, listingsOf, dishesOf, drinkOf, willShow = (_a, _no) => false }, today) {
  const out = {}, put = (storeId, x) => (out[storeId] ??= []).push(x);
  for (const a of accounts) {
    const rows = rowsOf(a.id);
    if (!rows.length || !MEDIA_OPS[a.media]) continue;
    const alone = accounts.filter((z) => z.store_id === a.store_id && z.media === a.media).length === 1;
    const mine = courses.filter((c) => c.store_id === a.store_id && ((c.brand_id ?? null) === (a.brand_id ?? null) || (!c.brand_id && alone)));
    const readAt = rows.reduce((m, r) => r.read_at < m ? r.read_at : m, rows[0].read_at), seen = new Set(), known = new Set();
    const at = (c) => ["now", "next", "past", "draft"].indexOf(phaseOf(c, today));
    for (const c of [...mine].sort((x, y) => at(x) - at(y))) {
      const listing = listingsOf(c.id).find((l) => l.media === a.media), no = listing?.media_course_id;
      if (!no) continue;
      known.add(no);
      if (seen.has(no)) continue;
      seen.add(no); // 時期違いは、いま載せている内容だけを見る
      const row = rows.find((r) => r.media_course_id === no) ?? null, dishes = dishesOf(c.id), drink = drinkOf(c);
      const o = outsideOf(a.media, preview(a.media, c, dishes, drink, listing), listing, row, readAt);
      if (o?.kind === "stopped" && willShow(a.id, no)) continue; // 載せる予約が入っている
      if (!o || (o.kind !== "back" && phaseOf(c, today) !== "now")) continue;
      const base = o.kind === "changed" ? baseFix(a.media, c, dishes, drink, listing, row, o.items.map((i) => i.key)).keys : [];
      put(a.store_id, { kind: o.kind, courseId: c.id, name: c.name, media: a.media, accountId: a.id, items: o.items.map((i) => ({ ...i, base: base.includes(i.key) })) });
    }
    const news = rows.filter((r) => r.listed && !known.has(r.media_course_id) && !(a.hidden_nos ?? []).includes(r.media_course_id) && !notCourse(text(r.fields?.[MEDIA_OPS[a.media].titleKey])));
    if (news.length) put(a.store_id, { kind: "unknown", accountId: a.id, media: a.media, rows: news.map((r) => ({ no: r.media_course_id, title: text(r.fields?.[MEDIA_OPS[a.media].titleKey]) })) });
  }
  return out;
}

// ---- 写真の決まり（媒体ごと。ここだけで持つ）----
// rw:rh = 形、w×h = 出す大きさ、minW×minH = これより小さいと使えない（0 は決まりなし）、maxBytes = 容量、count = コースに何枚、caption = 説明の字数（0 は無し）
// confirmed: false = 形と出す大きさは仮の値（食べログは、最小370・500KB・JPEG だけ確かめてある）
// ホットペッパーは、管理画面の切り抜きが正方形だけ・480以上がおすすめ・32MBまで。ぐるなびは、今載っている写真が全部1280の正方形（2026-12-25 に確認）
export const PHOTO = {
  tabelog: { rw: 1, rh: 1, w: 1000, h: 1000, minW: 370, minH: 370, maxBytes: 500 * 1024, count: 1, caption: 0, confirmed: false },
  hotpepper: { rw: 1, rh: 1, w: 1280, h: 1280, minW: 0, minH: 0, maxBytes: 5 * 1024 * 1024, count: 1, caption: 0, confirmed: true },
  gnavi: { rw: 1, rh: 1, w: 1280, h: 1280, minW: 0, minH: 0, maxBytes: 5 * 1024 * 1024, count: 10, caption: 30, confirmed: true },
  retty: { rw: 1, rh: 1, w: 1280, h: 1280, minW: 200, minH: 200, maxBytes: 5 * 1024 * 1024, count: 1, caption: 0, confirmed: false }, // 「200px以上の正方形」とだけ書いてある
};
// 切り抜き {x, y, w, h} は、元の写真（W×H）に対する割合（0〜1）
// 左上を (x, y)、横幅を w にして、媒体の形のまま写真の中に収める
export function clampCrop(media, W, H, x, y, w) {
  const { rw, rh } = PHOTO[media], hPerW = (W * rh) / (rw * H), max = Math.min(1, 1 / hPerW);
  const cw = Math.min(Math.max(w, Math.min(0.05, max)), max), ch = Math.min(1, cw * hPerW);
  return { x: Math.min(Math.max(x, 0), 1 - cw), y: Math.min(Math.max(y, 0), 1 - ch), w: cw, h: ch };
}
// 初めの切り抜き（真ん中・いっぱい）
export function initialCrop(media, W, H) {
  const c = clampCrop(media, W, H, 0, 0, 1);
  return { ...c, x: (1 - c.w) / 2, y: (1 - c.h) / 2 };
}
export const sameShape = (media, w, h) => Math.abs((w * PHOTO[media].rh) / (h * PHOTO[media].rw) - 1) <= 0.01;
// 切り抜きの点検（おかしいときは、その理由）
export function checkCrop(media, W, H, c) {
  if (![c?.x, c?.y, c?.w, c?.h].every((v) => typeof v === "number" && Number.isFinite(v))) return "切り抜く場所が正しくありません";
  if (c.x < 0 || c.y < 0 || c.w <= 0 || c.h <= 0 || c.x + c.w > 1.000001 || c.y + c.h > 1.000001) return "切り抜く場所が、写真の外に出ています";
  return sameShape(media, c.w * W, c.h * H) ? "" : "切り抜きの形が、この媒体の形と違います";
}
// 出す大きさ。元が小さいときは引き伸ばさず、小さいまま出す
export function outSize(media, W, H, c) {
  const d = PHOTO[media], w = Math.max(1, Math.min(d.w, Math.round(c.w * W)));
  return { w, h: Math.max(1, Math.round((w * d.rh) / d.rw)) };
}
export function cropNote(media, W, H, c) {
  const d = PHOTO[media], out = outSize(media, W, H, c);
  if (out.w < d.minW || out.h < d.minH) return { level: "bad", text: `小さすぎて使えません（横${d.minW}・縦${d.minH}より大きく切り抜いてください）` };
  return out.w < d.w * 0.6 ? { level: "warn", text: "元の写真が小さいので、ぼやけることがあります" } : { level: "", text: "" };
}
// その媒体に出す写真（順番のまま、使う設定で、小さすぎない物を、決まりの枚数まで）
export function photosFor(media, photos) {
  return photos.map((p) => {
    const saved = p.crops?.[media];
    const crop = saved ? { x: saved.x, y: saved.y, w: saved.w, h: saved.h } : initialCrop(media, p.width, p.height);
    return { photo: p, saved: saved ?? null, crop };
  }).filter((v) => v.saved?.enabled !== false && cropNote(media, v.photo.width, v.photo.height, v.crop).level !== "bad").slice(0, PHOTO[media].count);
}

// ---- 媒体のログインの表（お店・看板 × 媒体） ----
// auto = 自動でログインして読み書きできる媒体。ほかは、ID・パスワードの登録だけ
export const LOGIN_MEDIA = [
  { key: "tabelog", name: "食べログ", auto: true }, { key: "gnavi", name: "ぐるなび", auto: true }, { key: "hotpepper", name: "ホットペッパー", auto: true },
  { key: "retty", name: "Retty", auto: true }, { key: "hitosara", name: "ヒトサラ", auto: false },
];
// 社内情報管理の登録はお店まで。看板は、サービス名に入っていればそれ、無ければお店の名前と同じ看板（主な看板）
export function brandOfCred(service, store) {
  if (!store.brands.length) return null;
  const named = store.brands.filter((b) => String(service ?? "").includes(b.name)).sort((a, b) => b.name.length - a.name.length)[0];
  return (named ?? store.brands.find((b) => store.name.startsWith(b.name)) ?? store.brands[0]).id;
}
// data = login_list の返事。state: connected / failed / checking / found / pick / ready / empty / saved / none / unused
export function loginBoard(data) {
  const creds = [...data.info.items, ...data.logins.filter((l) => l.credentialId).map((l) => ({ id: l.credentialId, media: l.media, service: l.service, storeIds: l.storeIds, idHint: l.idHint, ready: true, login: l }))];
  const busy = (l) => ["queued", "running"].includes(l.job?.status);
  const cell = (store, brandId, m) => {
    const here = (x) => x && x.storeId === store.id && (x.brandId ?? null) === brandId;
    // 載せていない = 人が決めた物と、つながり・ID・広告費のどの手がかりも無い物
    const use = (data.uses ?? []).find((u) => here(u) && u.media === m.key);
    const unused = () => use?.state === "off" ? "unused" : "none";
    for (const l of data.logins) for (const shop of l.media === m.key ? l.shops : []) {
      if (here(shop.account)) return { state: busy(l) ? "checking" : l.status === "failed" ? "failed" : "connected", login: l, shop };
    }
    const mine = creds.filter((k) => k.media === m.key && k.storeIds.includes(store.id) && brandOfCred(k.service, store) === brandId);
    const cred = mine.find((k) => k.login) ?? mine.find((k) => k.ready) ?? mine[0], more = mine.length > 1;
    for (const l of data.logins) for (const shop of l.media === m.key ? l.shops : []) {
      if (!shop.account && !shop.elsewhere && here(shop.suggest)) return { state: busy(l) ? "checking" : "found", login: l, shop, cred, more };
    }
    if (cred?.login) {
      const l = cred.login;
      // 見えたお店が全部、同じお店のほかの看板の物なら、この看板の ID ではない
      const other = (f) => { const x = f.account ?? f.suggest; return x && x.storeId === store.id && (x.brandId ?? null) !== brandId; };
      // （1つの ID で、ほかのお店の看板も見えるときは、全部の行き先が決まっていれば同じ）
      if (l.status === "ok" && l.shops.some(other) && l.shops.every((f) => f.account || f.suggest || f.elsewhere)) return { state: unused() };
      return { state: busy(l) ? "checking" : l.status === "failed" ? "failed" : "pick", login: l, cred, more };
    }
    // guess: 登録に看板の名前が無いので、仮に主な看板の所に出している
    const guess = store.brands.length > 1 && !store.brands.some((b) => String(cred?.service ?? "").includes(b.name));
    if (cred) return { state: !cred.ready ? "empty" : m.auto ? "ready" : "saved", cred, more, guess };
    return { state: unused() };
  };
  const units = data.stores.flatMap((s) => (s.brands.length ? s.brands : [{ id: null, name: "" }]).map((b) => ({
    storeId: s.id, brandId: b.id, storeName: s.name, brandName: b.name, several: s.brands.length > 1, off: !s.brands.length, corporationId: s.corporationId,
    cells: LOGIN_MEDIA.map((m) => ({ media: m.key, name: m.name, auto: m.auto, by: (data.uses ?? []).find((u) => u.storeId === s.id && u.brandId === b.id && u.media === m.key)?.by, ...cell(s, b.id, m) })),
  })));
  const used = new Set(units.flatMap((u) => u.cells.map((c) => c.cred?.id)).filter(Boolean));
  const shown = (l, f) => units.some((u) => u.cells.some((c) => c.login?.id === l.id && c.shop?.extId === f.extId));
  return {
    units,
    // どのお店の物か決まっていない登録と、案が出せなかったお店
    loose: data.info.items.filter((k) => !k.storeIds.length || (!used.has(k.id) && !k.covered && !k.storeIds.some((id) => data.stores.some((s) => s.id === id)))),
    shops: data.logins.flatMap((l) => l.shops.filter((f) => !f.account && !f.elsewhere && !shown(l, f)).map((f) => ({ login: l, shop: f }))),
  };
}

// ---- 統一の内容を直したとき、「その媒体だけの文」や「次の時期の内容」にも同じ直しを当てる（2026-12-28）----
// a0 → a1 の直しを、別の文 o の同じ所に当てる。当てる所がはっきりしないときは null（人が確かめる）
const lcsHunks = (A, B) => {
  const n = A.length, k = B.length, t = Array.from({ length: n + 1 }, () => new Uint16Array(k + 1)), out = [];
  for (let i = n - 1; i >= 0; i--) for (let j = k - 1; j >= 0; j--) t[i][j] = A[i] === B[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  let i = 0, j = 0, h = null;
  while (i < n || j < k) {
    if (i < n && j < k && A[i] === B[j]) { if (h) { h.after = A[i]; h = null; } i++; j++; continue; }
    if (!h) out.push(h = { del: [], ins: [], before: j ? B[j - 1] : null, after: null });
    if (j >= k || (i < n && t[i + 1][j] >= t[i][j + 1])) h.del.push(A[i++]); else h.ins.push(B[j++]);
  }
  return out;
};
const tokens = (s) => s.match(/\d+|[ぁ-ゖ]+|[ァ-ヺー]+|[一-龠々〆]+|[A-Za-z]+|[\s\S]/g) ?? [];
const comma = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
// 数字の置き換え（5500 と 5,500 のどちらの書き方でも。前後に数字が続く所は触らない）
const swapNumber = (s, a, b) => s.replace(new RegExp(`(?<![\\d,])(${a}|${comma(a)})(?![\\d]|,\\d)`, "g"), (x) => x.includes(",") ? comma(b) : String(b));
const times = (s, x) => x ? s.split(x).length - 1 : 0;
function followLine(a0, a1, o) {
  let out = o;
  for (const h of lcsHunks(tokens(a0), tokens(a1))) {
    const del = h.del.join(""), ins = h.ins.join(""), b = h.before ?? "", a = h.after ?? "";
    if (/^\d{3,}$/.test(del) && /^\d+$/.test(ins)) { const x = swapNumber(out, del, ins); if (x === out) return null; out = x; continue; }
    // 短い順に、1か所に決まる所を探す
    const p1 = b.slice(-1), q1 = a.slice(0, 1);
    const at = (del ? [["", ""], ["", q1], [p1, ""], [p1, q1], [b, a]] : [[b, a], [b.slice(-3), a.slice(0, 3)]]).find(([p, q]) => (p + del + q).length > (del ? 1 : 2) && times(out, p + del + q) === 1);
    if (!at) return null;
    out = out.replace(at[0] + del + at[1], () => at[0] + ins + at[1]);
  }
  return out;
}
const MARK = /^[\s◆◇●○・■□※★☆▼▶＊*]+/, core = (l) => l.replace(MARK, "").trim(), mark = (l) => l.match(MARK)?.[0] ?? "", dishPart = (l) => core(l).replace(/（.*）$/, "");
function followLines(a0, a1, o) {
  let L = o.split("\n");
  const find = (r) => {
    const same = L.map((l, i) => core(l) === core(r) ? i : -1).filter((i) => i >= 0);
    if (same.length) return same.length === 1 ? [same[0], true] : null;
    const name = dishPart(r), has = name.length < 2 ? [] : L.map((l, i) => l.includes(name) ? i : -1).filter((i) => i >= 0);
    return has.length === 1 ? [has[0], false] : null;
  };
  for (const h of lcsHunks(a0.split("\n"), a1.split("\n"))) {
    const del = h.del.filter((l) => core(l)), ins = h.ins.filter((l) => core(l));
    if (del.length === ins.length) {
      for (const [i, r] of del.entries()) {
        const f = find(r); if (!f) return null;
        const [n, whole] = f;
        if (whole) L[n] = mark(L[n]) + core(ins[i]);
        else { const x = dishPart(r) !== dishPart(ins[i]) ? L[n].replace(dishPart(r), () => dishPart(ins[i])) : null; if (x === null) return null; L[n] = x; }
      }
      continue;
    }
    let where = null, m = "";
    if (del.length) for (const r of del) { const f = find(r); if (!f || !f[1]) return null; where = f[0] - 1; m = mark(L[f[0]]); L.splice(f[0], 1); }
    else { // 足した行は、すぐ前の行のあとに入れる
      const all = a1.split("\n"), p = all.slice(0, all.indexOf(ins[0])).filter((l) => core(l)).pop(), f = p && find(p);
      if (!f) return null;
      where = f[0]; m = mark(L[f[0]]);
    }
    L.splice(where + 1, 0, ...ins.map((l) => (m || mark(l)) + core(l)));
  }
  return L.join("\n");
}
// 税抜の書き方（5000円(税込5500円)）は、割り切れる値段のときだけ付く。直しを比べるときは、税込だけにそろえる
const plainPrice = (s) => s.replace(/\d+円\(税込(\d+)円\)/g, "税込$1円");
// pairs = 値段の直し [[前, 後]]。後が null のときは、もう書けない数字（税抜が割り切れない）
export function follow(from, to, other, pairs = Array(0)) {
  let a0 = text(from), o = text(other); const a1 = text(to);
  if (a0 === a1) return o;
  if (o === a0) return a1;
  for (const [p, q] of pairs) {
    if (!p || p === q) continue;
    if (q === null || q === undefined || q === "") { if (swapNumber(o, p, 0) !== o) return null; continue; }
    a0 = swapNumber(a0, p, q); o = swapNumber(o, p, q);
  }
  a0 = plainPrice(a0); const b = plainPrice(a1);
  if (a0 === b) return o;
  return (a0 + b).includes("\n") ? followLines(a0, b, o) ?? followLine(a0, b, o) : followLine(a0, b, o);
}
export const pricePairs = (c0, c1) => [[c0.price_in, c1.price_in], [taxOut(c0.price_in), taxOut(c1.price_in)], [c0.list_price_in, c1.list_price_in]].filter(([a, b]) => a && String(a) !== String(b ?? ""))
  .map(([a, b]) => [Number(a), b ? Number(b) : null]);
const autosOf = (media, t) => Object.fromEntries(preview(media, t.course, t.dishes, t.drink, null).map((x) => [x.key, x.auto]));
// t0 → t1（{course, dishes, drink}）の直しを、その媒体だけの文 over に当てる。moved = 一緒に直した欄、stuck = 前のままの欄
export function followOver(media, t0, t1, over) {
  const a = autosOf(media, t0), b = autosOf(media, t1), pairs = pricePairs(t0.course, t1.course), out = { ...over }, moved = [], stuck = [];
  for (const k of Object.keys(over ?? {})) {
    if ((a[k] ?? "") === (b[k] ?? "")) continue;
    if (sameText(over[k], b[k] ?? "")) continue; // もう同じ内容になっている
    const v = follow(a[k] ?? "", b[k] ?? "", over[k], pairs);
    if (v === null || v === text(over[k])) { stuck.push(k); continue; }
    out[k] = v; moved.push(k);
  }
  return { over: out, moved, stuck };
}
const CARRY = { name: "コース名", headline: "目玉の料理", prefix: "季節の言葉", price_in: "値段", list_price_in: "割引前の値段", description: "コースの説明", top_note: "料理の前の文", dishes_note: "料理のあとの文",
  drink_plan_id: "飲み放題", stay_minutes: "滞在時間", min_people: "人数（最少）", max_people: "人数（最多）", caution: "注意事項", question: "予約時の質問", net_reservation: "ネット予約", brand_id: "看板", match_word: "予約と合わせる言葉" };
const WORDS = ["name", "headline", "prefix", "description", "top_note", "dishes_note", "caution", "question"];
const flat = (v) => typeof v === "boolean" ? v : text(v);
const dishKey = (d) => JSON.stringify([text(d.name), text(d.note), text(d.offset_minutes), text(d.station)]);
function carryDishes(a, b, n) { // null = 当てられない所がある
  const A = a.map(dishKey), B = b.map(dishKey), N = n.map(dishKey);
  if (A.join() === N.join()) return b.map((d) => ({ ...d }));
  if (a.length !== b.length) return null;
  const out = n.map((d) => ({ ...d }));
  for (const [i, x] of A.entries()) {
    if (x === B[i]) continue;
    const at = n.map((d, j) => text(d.name) === text(a[i].name) ? j : -1).filter((j) => j >= 0);
    if (at.length !== 1) return null;
    for (const k of ["name", "note", "offset_minutes", "station"]) if (text(a[i][k]) !== text(b[i][k])) { if (text(n[at[0]][k]) !== text(a[i][k])) return null; out[at[0]][k] = b[i][k]; }
  }
  return out;
}
// 今の内容の直し（t0 → t1）を、次の時期の内容 n にも入れる。同じだった所だけ。違う値にしてある所は、そのまま残して left に書く
// t = { course, dishes, drink, over: {媒体: {欄: 文}} }。drinkOf = 飲み放題の番号 → 中身
export function carryOver(t0, t1, n, drinkOf) {
  const course = { ...n.course }, left = [], did = [];
  for (const [k, label] of Object.entries(CARRY)) {
    const a = flat(t0.course[k]), b = flat(t1.course[k]), x = flat(n.course[k]);
    if (a === b || x === b) continue;
    const v = x === a ? t1.course[k] : WORDS.includes(k) ? follow(a, b, x, pricePairs(t0.course, t1.course)) : null;
    if (v === null && x !== a) { left.push(label); continue; }
    course[k] = v; did.push(label);
  }
  let dishes = n.dishes;
  if (t0.dishes.map(dishKey).join() !== t1.dishes.map(dishKey).join() && n.dishes.map(dishKey).join() !== t1.dishes.map(dishKey).join()) {
    const v = carryDishes(t0.dishes, t1.dishes, n.dishes);
    if (v) { dishes = v; did.push("料理"); } else left.push("料理");
  }
  const after = { course, dishes, drink: drinkOf(course.drink_plan_id) }, over = {};
  for (const m of Object.keys(MEDIA)) {
    const o0 = t0.over[m] ?? {}, o1 = t1.over[m] ?? {}, f = followOver(m, n, after, n.over[m] ?? {}), out = f.over;
    const A = autosOf(m, t0), B = autosOf(m, t1), N0 = autosOf(m, n), label = (k) => `${MEDIA[m].name}の${(preview(m, t1.course, t1.dishes, t1.drink, { overrides: o1 }).find((x) => x.key === k) ?? preview(m, t0.course, t0.dishes, t0.drink, { overrides: o0 }).find((x) => x.key === k))?.label ?? k}`;
    const stuck = new Set(f.stuck);
    for (const k of new Set([...Object.keys(o0), ...Object.keys(o1)])) {
      if ((o0[k] ?? null) === (o1[k] ?? null)) continue; // 媒体だけの文を、人が直した欄だけ
      const was = o0[k] ?? A[k] ?? "", now = o1[k] ?? B[k] ?? "", next = n.over[m]?.[k] ?? N0[k] ?? "";
      if (sameText(out[k] ?? autosOf(m, after)[k] ?? "", now)) { stuck.delete(k); continue; }
      const v = sameText(was, next) ? now : follow(was, now, next, pricePairs(t0.course, t1.course));
      if (v === null || v === text(next)) { stuck.add(k); continue; }
      if (o1[k] === undefined && sameText(was, next)) delete out[k]; else out[k] = v;
      stuck.delete(k); did.push(label(k));
    }
    over[m] = out; left.push(...[...stuck].map(label));
  }
  return { course, dishes, over, did: [...new Set(did)], left: [...new Set(left)] };
}
