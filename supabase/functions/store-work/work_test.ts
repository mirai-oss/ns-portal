// deno-lint-ignore-file no-explicit-any
import { assertEquals as eq, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { dayOf, handle, makeWho, minuteOf, pinHash, pinOf, readWho, todays, weakPin } from "./core.ts";
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-key");
const U = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222", now = new Date("2026-12-31T06:30:00Z"); // 15:30

Deno.test("営業日の分: 朝5時で切り替わり、夜中は24時から続く", () => {
  eq(minuteOf(now), 930);
  eq(minuteOf(new Date("2026-12-31T15:20:00Z")), 1460); // 0:20
  eq(minuteOf(new Date("2026-12-31T19:59:00Z")), 1739); // 4:59
  eq(minuteOf(new Date("2026-12-31T20:00:00Z")), 300); // 5:00
});
Deno.test("今日の項目: 曜日とお店で選ぶ", () => {
  eq(dayOf("2026-12-31"), 4);
  const I = (id: string, o: any = {}) => ({ id, sort: 1, store_id: null, days: null, ...o });
  eq(todays([I("b", { sort: 2 }), I("a"), I("木", { days: [4], sort: 3 }), I("金", { days: [5] }), I("他の店", { store_id: "x" }), I("この店", { store_id: "s", sort: 4 })], "s", "2026-12-31").map((x) => x.id), ["a", "b", "木", "この店"]);
});
Deno.test("4けた: 全角も読む・4けた以外は断る・当てやすい番号", async () => {
  eq(pinOf("１２３５"), "1235"); for (const x of ["123", "12345", "12a4", "", null]) assertThrows(() => pinOf(x));
  eq(["0000", "1234", "9876", "7890", "4321", "1235", "0707"].map(weakPin), [true, true, true, true, true, false, false]);
  eq(await pinHash(U, "1235") === await pinHash(U2, "1235"), false); // 同じ番号でも人が違えば別の値
});
Deno.test("担当の印: 20分・同じ端末だけ・書き換えは通らない", async () => {
  const w = await makeWho(U, "d1", now);
  eq(await readWho(w, "d1", now), U);
  await assertRejects(() => readWho(w, "d2", now)); await assertRejects(() => readWho(w, "d1", new Date(now.getTime() + 12e5)));
  await assertRejects(() => readWho(w.replace(U, U2), "d1", now)); await assertRejects(() => readWho("", "d1", now));
  const [u, e, s] = w.split("."); await assertRejects(() => readWho(`${u}.${Number(e) + 1}.${s}`, "d1", now));
});
// 使う所だけの作り物。どの表も、決めた行をそのまま返す
const fake = (t: Record<string, any[]>) => ({ from: (n: string) => { const q: any = new Proxy({}, { get: (_o, k) => k === "then" ? (f: any) => f({ data: t[n] ?? [], error: null }) : k === "maybeSingle" ? () => Promise.resolve({ data: (t[n] ?? [])[0] ?? null, error: null }) : () => q }); return q; } }) as any;
const live = [{ store_id: U, stores: { id: U, name: "本店", sort_order: 1, is_active: true } }];
Deno.test("権限: ログインなし・一般の人・ほかのお店", async () => {
  const code = async (p: Promise<any>) => { try { await p; return "通った"; } catch (e) { return (e as any).code || (e as Error).message; } };
  eq(await code(handle(fake({}), { action: "me" }, () => Promise.resolve(null), now)), "login");
  const al = fake({ users: [{ id: U2, role: "AL", is_active: true, name: "人" }], user_stores: [{ store_id: U, user_id: U2 }], stw_stores: live }), as = () => Promise.resolve(U2);
  eq((await handle(al, { action: "me" }, as, now)), { kind: "user", admin: false, manage: false, name: "人", stores: [{ id: U, name: "本店" }] });
  for (const x of ["hq_send", "hq_list", "hq_ok", "hq_fault", "hq_upload"]) eq(await code(handle(al, { action: x, store_id: U }, as, now)), "forbidden");
  eq(await code(handle(al, { action: "pin_reset", store_id: U, user_id: U2 }, as, now)), "forbidden");
  eq(await code(handle(al, { action: "day", store_id: U, date: "2026-12-30" }, as, now)), "forbidden");
  eq(await code(handle(al, { action: "day", store_id: U2 }, as, now)), "forbidden");
  eq(await code(handle(al, { action: "pin", store_id: U, user_id: U2, pin: "1235" }, as, now)), "input");
});
