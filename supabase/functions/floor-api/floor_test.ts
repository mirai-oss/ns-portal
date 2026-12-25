// deno-lint-ignore-file no-explicit-any
import { assertEquals as eq, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { businessDate, flagsOf, handle, matchCourse, nameKey, pressedAt, surname } from "./core.ts";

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
    for (const m of ["select", "eq", "in", "is", "or", "gte", "order", "limit", "insert", "update", "upsert"]) q[m] = (...a: any[]) => { if (["insert", "update", "upsert"].includes(m)) log.push([t, m, a[0]]); return q; };
    return q; };
  return { sb: { from, rpc: (n: string, a: any) => { log.push([n, a]); return Promise.resolve({ data: null, error: null }); } } as any, log };
}
const user = (storeIds: string[]) => () => Promise.resolve({ id: "u", admin: false, master: false, storeIds, corpIds: [] });
const nobody = () => Promise.reject(new Error("ログインの確認まで来てはいけない"));
Deno.test("ほかの店・登録の外れた端末・端末からの登録操作は断る", async () => {
  const kind = async (p: Promise<any>) => { try { await p; return "ok"; } catch (e) { return (e as any).code; } };
  const dev = { flr_devices: [{ id: "d", store_id: ST, label: "1号", last_seen_at: new Date().toISOString(), stores: { is_active: true } }] }, key = "a".repeat(64);
  for (const action of ["day", "start", "serve", "finish", "edit", "remove", "device_list", "device_new", "device_revoke"]) {
    eq(await kind(handle(fake({}).sb, { action, store_id: OT }, user([ST]))), "forbidden", action);
    eq(await kind(handle(fake(dev).sb, { action, store_id: OT, device: key }, nobody)), "forbidden", action);
  }
  for (const action of ["device_list", "device_new", "device_revoke"]) eq(await kind(handle(fake(dev).sb, { action, store_id: ST, device: key, label: "x" }, nobody)), "forbidden", action);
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
