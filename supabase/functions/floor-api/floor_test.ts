// deno-lint-ignore-file no-explicit-any
import { assertEquals as eq, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { brandHint, businessDate, courseText, dishManuals, recipeOut, isCourse, kindOf, plannedAt, flagsOf, handle, matchCourse, nameKey, onBoard, pressedAt, surname, seatsOf, sameCourse } from "./core.ts";

const D = (n: number, p = "皿") => Array.from({ length: n }, (_, i) => ({ seq: i + 1, name: p + i, note: "" }));
const C = (id: string, name: string, w: string, n: number, brand = "a", p = "皿") => ({ id, name, match_word: w, brand_id: brand, dishes: D(n, p) });
const book = (o: any = {}) => ({ courses: [C("take", "竹コース", "竹コース", 7), C("ume", "梅コース", "梅コース", 6)], titles: new Map<string, string | null>(), learned: new Map<string, string | null>(), ...o });

Deno.test("営業日は朝5時で切り替わる", () => {
  eq(businessDate(new Date("2026-12-25T19:59:00Z")), "2026-12-25"); // 26日 4:59
  eq(businessDate(new Date("2026-12-25T20:00:00Z")), "2026-12-26"); // 26日 5:00
});
Deno.test("押した時刻: 先の時刻は今に、2日より古いものは断る", () => {
  const now = new Date("2026-12-25T10:00:00Z");
  eq(pressedAt("2026-12-25T11:00:00Z", now), now.toISOString());
  eq(pressedAt("だめ", now), now.toISOString());
  eq(pressedAt("2026-12-25T09:00:00+00:00", now), "2026-12-25T09:00:00.000Z");
  assertThrows(() => pressedAt("2026-12-20T09:00:00Z", now));
});
Deno.test("名前は名字だけ。分けられないときは出さない", () => {
  eq([surname("山田 太郎"), surname("山田　太郎"), surname("山田太郎"), surname(""), surname(null)], ["山田", "山田", null, null, null]);
});
Deno.test("札: メモの本文は返さず、決まった言葉だけ", () => {
  eq(flagsOf("海老アレルギーあり。誕生日です 090-0000-0000"), ["アレルギー", "記念日"]);
  eq(flagsOf("ｱﾚﾙｷﾞｰ"), ["アレルギー"]);
  eq(flagsOf(null, ""), []);
});
Deno.test("コースの照合", () => {
  const T = "忘年会に◎【東京サムゲタン+旬魚3種＜竹コース＞】2H飲み放題付全7品5500円(税込6050円)";
  eq(matchCourse(T, book()), { course_id: "take", match: "word", count_differs: false });
  eq(matchCourse(T.replace("全7品", "全8品"), book()).count_differs, true);
  eq(matchCourse("お席のみのご予約", book()), { course_id: null, match: "seat_only", count_differs: false });
  eq(matchCourse("席のみ", book()).match, "seat_only");
  eq(matchCourse("", book()).match, "none");
  eq(matchCourse("会計15％", book()).match, "none");
  eq(matchCourse(T, book({ titles: new Map([[nameKey(T), "ume"]]) })), { course_id: "ume", match: "title", count_differs: true });
  eq(matchCourse(T, book({ learned: new Map([[nameKey(T), null]]) })), { course_id: null, match: "known", count_differs: false });
  eq(matchCourse(T, book({ learned: new Map([[nameKey(T), "もう無い"]]) })).match, "word"); // 覚えたコースが終わっていたら、覚えていないのと同じ
});
Deno.test("看板が2つある店: 料理が同じなら1つに、違えば現場で選ぶ", () => {
  const T = "忘年会に☆日和コース/4980円";
  eq(matchCourse(T, book({ courses: [C("x", "日和コース", "日和コース", 7), C("y", "日和コース", "日和コース", 7, "b")] })).course_id, "x");
  eq(matchCourse(T, book({ courses: [C("x", "日和コース", "日和コース", 7), C("y", "日和コース", "日和コース", 7, "b", "別")] })), { course_id: null, match: "ask", count_differs: false });
  const same = [C("x", "日和コース", "日和コース", 7), { ...C("y", "日和コース", "日和コース", 7), dishes: D(7, "別") }]; // 同じ看板に同じ名前で中身が違う
  eq(matchCourse(T, book({ courses: same })).match, "ask");
});

// ---- 店の外は見せない（にせの DB）----
const ST = "11111111-1111-4111-8111-111111111111", OT = "22222222-2222-4222-8222-222222222222";
function fake(tables: Record<string, any[]>) {
  const log: any[] = [];
  const from = (t: string) => { const q: any = { then: (f: any, g: any) => Promise.resolve({ data: tables[t] ?? [], error: null }).then(f, g) };
    for (const m of ["select", "eq", "in", "is", "or", "gte", "order", "limit", "neq", "lte", "maybeSingle", "insert", "update", "upsert", "delete"]) q[m] = (...a: any[]) => { if (["insert", "update", "upsert"].includes(m)) log.push([t, m, a[0]]); return q; };
    return q; };
  return { sb: { from, rpc: (n: string, a: any) => { log.push([n, a]); return Promise.resolve({ data: null, error: null }); } } as any, log };
}
const user = (storeIds: string[]) => () => Promise.resolve({ id: "u", admin: false, master: false, storeIds, corpIds: [] });
const nobody = () => Promise.reject(new Error("ログインの確認まで来てはいけない"));
Deno.test("ほかの店・登録の外れた端末・端末からの登録操作は断る", async () => {
  const kind = async (p: Promise<any>) => { try { await p; return "ok"; } catch (e) { return (e as any).code; } };
  const dev = { flr_devices: [{ id: "d", store_id: ST, label: "1号", last_seen_at: new Date().toISOString(), stores: { is_active: true } }] }, key = "a".repeat(64);
  for (const action of ["day", "start", "serve", "item", "manuals", "dish_link", "finish", "edit", "remove", "not_course", "device_list", "device_new", "device_revoke"]) {
    eq(await kind(handle(fake({}).sb, { action, store_id: OT }, user([ST]))), "forbidden", action);
    eq(await kind(handle(fake(dev).sb, { action, store_id: OT, device: key }, nobody)), "forbidden", action);
  }
  for (const action of ["dish_link", "device_list", "device_new", "device_revoke"]) eq(await kind(handle(fake(dev).sb, { action, store_id: ST, device: key, label: "x" }, nobody)), "forbidden", action);
  eq(await kind(handle(fake({}).sb, { action: "me", device: key }, nobody)), "device_gone");
  eq(await kind(handle(fake(dev).sb, { action: "me", device: "" }, nobody)), "device_gone"); // 空の鍵でログインの方へ抜けない
  eq(await kind(handle(fake({}).sb, { action: "pair", code: "123" }, nobody)), "bad_code");
  await assertRejects(() => handle(fake({}).sb, { action: "serve", store_id: ST, visit_id: "x", seq: 1 }, user([ST])));
});
Deno.test("端末の登録: 数字そのものは残さず、ハッシュだけを持つ", async () => {
  const f = fake({}), r = await handle(f.sb, { action: "device_new", store_id: ST, label: "ホール1" }, user([ST]));
  eq(/^\d{8}$/.test(r.code), true);
  eq(JSON.stringify(f.log).includes(r.code), false);
  eq(f.log[0][2].pair_hash.length, 64);
});

Deno.test("メニュー欄の短い書き方", () => {
  const k = book({ courses: [C("take", "竹コース", "竹コース", 7), C("nichi", "日和コース", "日和コース", 8), C("toku", "得コース", "得コース", 5)] });
  const m = (menu: string) => matchCourse(courseText({ course: "", menu }), k);
  eq(m("＜竹＞2H 全7品 5500円(税込6050)×1"), { course_id: "take", match: "word", count_differs: false });
  eq(m("新：芝ホル【日和3h/4980/8品】刺身3種、ねぎま×1").course_id, "nichi");
  eq(m("【席のみ】×1").match, "seat_only");
  eq(m("お席のみ　15%OFF　※他クーポン・コース併用不可×2").match, "seat_only");
  eq(m("【お得】2H飲み放題×1").match, "none"); // 「得」が入っているだけでは決めない
  eq(m("松竹梅の飲み比べ×1").match, "none");
  eq(courseText({ course: " 竹コース ", menu: "【席のみ】×1" }), "竹コース"); // コース欄があればそちら
  eq(courseText({ menu: "A×1, B×2" }), "A, B");
});
Deno.test("看板の手がかり", () => {
  const cs = [{ ...C("a", "日和コース", "日和コース", 7, "tk"), brand: "匠味 川崎店" }, { ...C("b", "日和コース", "日和コース", 7, "tr", "別"), brand: "鶏武者 川崎店" }], k = book({ courses: cs });
  eq([brandHint("HP匠味", cs), brandHint("LP鶏", cs), brandHint("", cs)], ["tk", "tr", null]);
  eq([matchCourse("【日和3h】", k, "tr").course_id, matchCourse("【日和3h】", k, null).match], ["b", "ask"]);
});

Deno.test("並べるのはコースだけ。空の予約とコースらしい予約は落とさない", () => {
  const k = book({ courses: [C("take", "竹コース", "竹コース", 7), C("nomi", "飲み放題プラン", "飲み放題プラン", 0)] });
  const f = (tx: string, ch = "電話予約", kk = k) => kindOf(tx, ch, matchCourse(tx, kk), kk.courses);
  eq([f("【竹コース】7品"), f("2H飲み放題プラン2000円"), f("お席のみ"), f("会計15%")], ["course", "other", "other", "other"]);
  eq([f("年末【定番コース】8品/3h"), f("【年末食べ飲み4950】2hもつ鍋"), f("小柴3h4980"), f("【3850食】2hもつ鍋付き")], ["unknown", "unknown", "unknown", "unknown"]);
  eq([f(""), f("", "ウォークイン")], ["blank", "other"]);
  eq(f("【定番コース】", "電話予約", book({ learned: new Map([[nameKey("【定番コース】"), null]]) })), "other");
});
Deno.test("これからの時刻は、今日の営業日の中だけ", () => {
  const now = new Date("2026-12-25T08:00:00Z"); // 17:00
  eq(plannedAt("2026-12-25T10:00:00Z", now), "2026-12-25T10:00:00.000Z");
  eq(plannedAt("2026-12-25T16:00:00Z", now), "2026-12-25T16:00:00.000Z"); // 26日 1:00 はまだ今日の営業
  assertThrows(() => plannedAt("2026-12-26T10:00:00Z", now)); assertThrows(() => plannedAt(null, now));
});

Deno.test("コースは料理が出るものだけ（飲み放題だけ・注意書きだけは対象外）", () => {
  const c = (...n: string[]) => ({ dishes: n.map((name, i) => ({ seq: i + 1, name })) });
  eq([isCourse(c("別途お通し代金+1人2品オーダー制になります。")), isCourse(c()), isCourse(c("枝豆", "王道の白もつ鍋")), isCourse(null)], [false, false, true, false]);
  const nomi = { ...C("n", "単品飲み放題", "単品飲み放題", 0), dishes: [{ seq: 1, name: "別途お通し代金+1人2品オーダー制になります。", note: "" }] }, k = book({ courses: [nomi] });
  const f = (tx: string) => kindOf(tx, "電話予約", matchCourse(tx, k), k.courses);
  eq([f("【単品飲み放題】2H"), f("二次会コース2h2000円(税込2200)"), f("2H飲み放題コース 2000円"), f("席のみコース")], ["other", "other", "other", "other"]);
  eq([f("歓送迎会【特別コース】2H飲み放題付 8品"), f("食べ飲み放題3h3500"), f("【年末食べ飲み4950】2hもつ鍋"), f("特別コース5000円")], ["unknown", "unknown", "unknown", "unknown"]); // 料理がありそうなものは落とさない
});
Deno.test("席の一覧: つなげた席は1席ずつに分け、番号の順に並べる", () => {
  eq(seatsOf(["T10", "T2, T1", "T9,T10", "C1", "はなれ2、はなれ1", "未配席", "", null, "T1.2", "VIP"]), ["C1", "T1", "T1.2", "T2", "T9", "T10", "VIP", "はなれ1", "はなれ2"]);
});
// ---- 端末で見られるお店 ----
const dbOf = (role: string, x: any = {}) => ({ users: { id: "boss", role, is_active: true, is_master: false, team_id: role === "TEAM" ? "t" : null, ...x }, user_stores: [{ store_id: ST }], team_stores: [{ store_id: OT }],
  stores: [{ id: ST, name: "A", is_active: true, corporation_id: "c" }, { id: OT, name: "B", is_active: true, corporation_id: "c" }], user_corporations: [{ corporation_id: "c" }] });
const pad = (all: boolean, more: any) => ({ flr_devices: [{ id: "d", store_id: ST, label: "1号", last_seen_at: new Date().toISOString(), all_stores: all, created_by: "boss", stores: { is_active: true } }], ...more });
Deno.test("端末: チーム長以上が登録した物は、その人の今の担当のお店。店長・辞めた人・1店だけの物は、つないだ店だけ", async () => {
  const can = async (t: any) => { try { await handle(fake(t).sb, { action: "not_course", store_id: OT, device: "a".repeat(64), reservation_id: "x" }, nobody); return true; } catch (e) { return (e as any).code; } };
  for (const role of ["TEAM", "HQ", "CEO"]) eq(await can(pad(true, dbOf(role))), true, role);
  eq(await can(pad(false, dbOf("CEO"))), "forbidden");
  eq(await can(pad(true, dbOf("TENCHO", {})) ), "forbidden");
  eq(await can(pad(true, dbOf("SHAIN"))), "forbidden");
  eq(await can(pad(true, dbOf("CEO", { is_active: false }))), "forbidden");
  eq(await can(pad(true, { ...dbOf("TEAM"), team_stores: [] })), "forbidden");
  // 担当でなくても、会社のお店を全部見られる印があれば見える。別の会社・お店ではない所は見えない
  const wide = (over: any = {}) => { const t: any = { ...dbOf("TEAM"), team_stores: [], flr_viewers: [{ corporation_id: "c" }] }; t.stores = t.stores.map((x: any) => ({ ...x, location_type: "store", ...(x.id === OT ? over : {}) })); return pad(true, t); };
  eq([await can(wide()), await can(wide({ corporation_id: "z" })), await can(wide({ location_type: "central_kitchen" }))], [true, "forbidden", "forbidden"]);
});
Deno.test("お店を切り替えられる端末は、チーム長以上だけが登録できる", async () => {
  const who = (lead: boolean) => () => Promise.resolve({ id: "u", admin: false, master: false, storeIds: [ST], corpIds: [], lead });
  const f = fake({}); await handle(f.sb, { action: "device_new", store_id: ST, label: "x", all: true }, who(true)); eq(f.log[0][2].all_stores, true);
  await assertRejects(() => handle(fake({}).sb, { action: "device_new", store_id: ST, label: "x", all: true }, who(false)));
  const g = fake({}); await handle(g.sb, { action: "device_new", store_id: ST, label: "x" }, who(false)); eq(g.log[0][2].all_stores, false);
});
Deno.test("お店の一覧には、予約帳を取り込んでいるお店だけが出る", async () => {
  const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "aaaaaaaa-0000-4000-8000-000000000002", C = "aaaaaaaa-0000-4000-8000-000000000003";
  const seen: Record<string, any> = {};
  const from = (t: string) => { let id = "", ids: string[] = []; const q: any = { then: (f: any, g: any) => Promise.resolve(t === "stores" ? { data: ids.map((x) => ({ id: x, name: x })), error: null } : id === C ? { data: null, error: { code: "x" } } : { data: id === A ? [{ id: "r" }] : [], error: null }).then(f, g) };
    for (const m of ["select", "eq", "in", "gte", "order", "limit"]) q[m] = (...a: any[]) => { if (a[0] === "store_id") id = a[1]; if (t === "stores" && m === "in") ids = a[1]; if (m === "gte") seen.from = a[1]; return q; };
    return q; };
  const r = await handle({ from } as any, { action: "me" }, user([A, B, C]));
  eq(r.stores.map((s: any) => s.id), [A, C]); // 予約帳が無い B は外す。確かめられない C は残す
  eq((Date.now() - Date.parse(seen.from)) / 864e5 < 62, true);
});

Deno.test("商品マニュアル: 決まった部品だけを渡し、安全でないリンクは捨てる", () => {
  const m = recipeOut({ id: "m", label: "唐揚げ", store_id: null, url: "javascript:alert(1)", content: [{ type: "photo", urls: ["http://x/a.jpg", "https://x/b.jpg"] }, { type: "ingredients", yield: "1皿", items: [{ name: "鶏もも", qty: "200g" }, { name: "" }] },
    { type: "steps", items: [{ text: "漬ける", prep: true }, { text: "揚げる", photo_url: "https://x/c.jpg", prep: "x" }, { text: "" }] }, { type: "text", role: "point", text: "熱いうちに" }, { type: "なぞ", text: "x" }] });
  eq([m.photo, m.url, m.common], ["https://x/b.jpg", null, true]);
  eq(m.blocks.map((b: any) => b.type), ["photo", "ingredients", "steps", "text"]);
  eq(m.blocks[1].items, [{ name: "鶏もも", qty: "200g" }]);
  eq(m.blocks[2].items, [{ text: "漬ける", photo: null, prep: true }, { text: "揚げる", photo: "https://x/c.jpg" }]); // prep = 仕込み
  eq(recipeOut({ id: "m", label: "x", content: null }).blocks, []);
});
Deno.test("料理とマニュアル: 同じ名前は自動、お店の分が先、手で結んだ分がいちばん強い", () => {
  const ms = [{ id: "s", label: "唐 揚げ", store_id: "x" }, { id: "c", label: "唐揚げ", store_id: null }, { id: "k", label: "サムゲタン", store_id: null }];
  const d = dishManuals(ms, [{ name_key: "名物!東京サムゲタン", manual_id: "k" }, { name_key: "消えた", manual_id: "無い" }]);
  eq(d["唐揚げ"].id, "s"); eq(d["名物!東京サムゲタン"].id, "k"); eq(d["消えた"], undefined);
});
Deno.test("台数とメモ", async () => {
  const V = "33333333-3333-4333-8333-333333333333", t = { flr_visits: [{ id: V, started_at: "x", flr_items: [] }] };
  const f = fake(t), go = (x: any) => handle(f.sb, { action: "item", store_id: ST, visit_id: V, seq: 1, ...x }, user([ST]));
  await go({ qty: 2, memo: " 1皿は別の料理 " }); eq(f.log.pop(), ["flr_items", "update", { qty: 2, memo: "1皿は別の料理" }]);
  await go({ qty: null }); eq(f.log.pop(), ["flr_items", "update", { qty: null }]);
  await go({ all: true, qty: 3, memo: "全部には付けない" }); eq(f.log.pop(), ["flr_items", "update", { qty: 3 }]);
  await assertRejects(() => go({ qty: 0 })); await assertRejects(() => go({ qty: 1.5 }));
});

Deno.test("時期で内容が替わったコースは、前に覚えた答えをその日の行に読み替える", () => {
  const all = [{ id: "dec", family_id: "f" }, { id: "jan", family_id: "f" }, { id: "x", family_id: "g" }];
  eq(sameCourse("dec", all, [all[1], all[2]]), "jan");
  eq(sameCourse("dec", all, [all[0], all[2]]), "dec");
  eq(sameCourse(null, all, all), null); // 「コースではない」と覚えた分は、そのまま
  eq(sameCourse("gone", all, all), "gone");
});

Deno.test("前の日の席は、押し忘れても次の日に出さない。朝5時をまたいで続く席だけ残す", () => {
  const now = new Date("2026-12-25T20:10:00Z"); // 26日 5:10
  const v = (visit_date: string, started_at: string | null) => onBoard({ visit_date, started_at }, "2026-12-26", now);
  eq(v("2026-12-26", null), true);
  eq(v("2026-12-25", "2026-12-25T17:00:00Z"), true); // 26日 2:00 に始めた
  eq(v("2026-12-25", "2026-12-25T10:00:00Z"), false); // 25日 19:00 に始めた
  eq(v("2026-12-25", null), false);
});
