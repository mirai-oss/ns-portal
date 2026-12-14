// corp-scope.ts の単体テスト。実行: deno test --allow-env supabase/functions/_shared/corp-scope.test.ts
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { applyCorpFilter, corpScopeEcho, NO_CORP_RESTRICTION, resolveCorpScope, storeIdsAt } from "./corp-scope.ts";
import { createClient } from "./fixtures/fake-supabase.ts";
import { A1, A2, B1, CORP_A, CORP_B, makeTables } from "./fixtures/keiei-world.ts";

function world(failTables: string[] = []) {
  (globalThis as any).__fakeDb = { tables: makeTables(), rpcs: {}, auth: {}, failTables };
  return createClient("http://x", "k") as any;
}

Deno.test("マスターは DB を読まずに制限なし（個人の許可があっても）", async () => {
  const sb = world(["info.user_corporations", "info.profiles"]); // 読もうとしたら失敗する設定
  assertEquals(await resolveCorpScope(sb, "u-master", { isMaster: true }), NO_CORP_RESTRICTION);
});
Deno.test("許可の設定が無い人は制限なし（従来どおり全法人）", async () => {
  const sb = world();
  for (const uid of ["u-ceo", "u-hq-free", "u-tencho-plain", "u-staff", "no-such-user"]) {
    assertEquals(await resolveCorpScope(sb, uid), { corporationIds: null, storeIds: null }, uid);
  }
});
Deno.test("個人の許可 → その法人（public の id に読み替え、法人に属する店舗は閉店済みも含む）", async () => {
  const sb = world();
  const s = await resolveCorpScope(sb, "u-hq-A");
  assertEquals(s.corporationIds, [CORP_A]);
  assertEquals([...s.storeIds!].sort(), [A1, A2]);
});
Deno.test("個人の許可が無く、役職の許可がある → 役職の法人", async () => {
  const sb = world();
  const s = await resolveCorpScope(sb, "u-team-roleB");
  assertEquals(s.corporationIds, [CORP_B]);
  assertEquals(s.storeIds, [B1]);
});
Deno.test("個人の許可と役職の許可の両方 → 個人が優先（役職の許可は見ない）", async () => {
  const sb = world();
  assertEquals((await resolveCorpScope(sb, "u-team-ucOverRole")).corporationIds, [CORP_A]);
});
Deno.test("役職の許可があっても profile が無効なら制限なし（DB の dep_unrestricted と同じ）", async () => {
  const sb = world();
  assertEquals(await resolveCorpScope(sb, "u-team-inactive"), { corporationIds: null, storeIds: null });
});
Deno.test("許可の法人が public に無い → 何も見せない（制限なしへ倒れない）", async () => {
  const sb = world();
  assertEquals(await resolveCorpScope(sb, "u-team-ghost"), { corporationIds: [], storeIds: [] });
});
Deno.test("uid が空 → 何も見せない", async () => {
  assertEquals(await resolveCorpScope(world(), ""), { corporationIds: [], storeIds: [] });
});
Deno.test("許可の設定を読めないときは例外（制限なしへ倒れない）", async () => {
  for (const t of ["info.user_corporations", "info.profiles", "info.role_corporations", "corporations", "stores", "store_corporation_periods"]) {
    const sb = world([t]);
    // role_corporations は、役職の許可の経路（u-team-roleB）でだけ読む／stores と corporations は限定された人だけが読む
    const uid = t === "info.role_corporations" ? "u-team-roleB" : "u-hq-A";
    await assertRejects(() => resolveCorpScope(sb, uid), Error, "法人の許可設定を読めませんでした");
  }
});
Deno.test("applyCorpFilter: 制限なしならクエリに触らない／法人の列が有れば法人で、無ければ店舗で絞る", () => {
  const calls: any[] = [];
  const q: any = { in(c: string, v: string[]) { calls.push([c, v]); return q; } };
  applyCorpFilter(q, NO_CORP_RESTRICTION, { storeCol: "store_id", corpCol: "corporation_id" });
  assertEquals(calls, []);
  const corp = { corporationIds: [CORP_A], storeIds: [A1, A2] };
  applyCorpFilter(q, corp, { storeCol: "store_id", corpCol: "corporation_id" });
  assertEquals(calls, [["corporation_id", [CORP_A]]]);
  calls.length = 0;
  applyCorpFilter(q, corp, { storeCol: "store_id" });
  assertEquals(calls, [["store_id", [A1, A2]]]);
  calls.length = 0;
  applyCorpFilter(q, { corporationIds: [], storeIds: [] }, { storeCol: "store_id" });
  assertEquals(calls, [["store_id", []]]);
});
Deno.test("corpScopeEcho: 制限なしは何も足さない", () => {
  assertEquals(corpScopeEcho(NO_CORP_RESTRICTION), {});
  assertEquals(corpScopeEcho({ corporationIds: [CORP_A], storeIds: [] }), { corporationIds: [CORP_A] });
  assert(Object.isFrozen(NO_CORP_RESTRICTION));
});


// ---- 2026-12-15 追加: 店舗の法人が途中で変わっても、過去は元の法人のもの（店舗×日付） ----
function movedWorld() {
  const sb = world();
  const d = (globalThis as any).__fakeDb;
  // B1 は 2026-10-31 まで A 法人、2026-11-01 から B 法人（stores の今の法人は B）
  d.tables.store_corporation_periods = d.tables.store_corporation_periods.filter((p: any) => p.store_id !== B1).concat([
    { store_id: B1, corporation_id: CORP_A, valid_from: "2000-01-01", valid_to: "2026-10-31" },
    { store_id: B1, corporation_id: CORP_B, valid_from: "2026-11-01", valid_to: null },
  ]);
  d.tables.kd_t = [
    { id: 1, store_id: B1, d: "2026-10-20" }, { id: 2, store_id: B1, d: "2026-11-05" },
    { id: 3, store_id: A1, d: "2026-11-05" }, { id: 4, store_id: B1, d: "2026-10-31" }, { id: 5, store_id: B1, d: "2026-11-01" },
  ];
  d.tables.kd_m = [{ id: 1, store_id: B1, ym: "2026-10" }, { id: 2, store_id: B1, ym: "2026-11" }, { id: 3, store_id: A1, ym: "2026-11" }];
  return sb;
}
const ids = (r: any) => (r.data as any[]).map((x) => x.id).sort();
Deno.test("店舗×期間: 元の法人(A)は、移った店舗(B1)の10月以前だけ見える／新しい法人(B)は11月以降だけ", async () => {
  const sb = movedWorld();
  const a = await resolveCorpScope(sb, "u-hq-A");
  assertEquals(a.corporationIds, [CORP_A]);
  assert(a.storeIds!.includes(B1), "過去の所属は storeIds に含まれる（上位の集合）");
  assertEquals(storeIdsAt(a, "2026-10-15")!.sort(), [A1, A2, B1]);
  assertEquals(storeIdsAt(a, "2026-11-15")!.sort(), [A1, A2]);
  const day = (corp: any) => applyCorpFilter(sb.from("kd_t").select("*"), corp, { storeCol: "store_id", dateCol: "d", dateKind: "day" });
  assertEquals(ids(await day(a)), [1, 3, 4]);               // B1 の 10/20・10/31 は A、B1 の 11/05・11/01 は見えない、A1 は全期間
  const b = await resolveCorpScope(sb, "u-team-roleB");
  assertEquals(ids(await day(b)), [2, 5]);                   // B1 の 11/05・11/01 だけ
  const mon = (corp: any) => applyCorpFilter(sb.from("kd_m").select("*"), corp, { storeCol: "store_id", dateCol: "ym", dateKind: "ym" });
  assertEquals(ids(await mon(a)), [1, 3]);
  assertEquals(ids(await mon(b)), [2]);
});
Deno.test("店舗×期間: 全期間の所属だけなら従来どおり in で絞る（今の見え方は変わらない）", async () => {
  const sb = world();
  const a = await resolveCorpScope(sb, "u-hq-A");
  const calls: any[] = [];
  const q: any = { in(c: string, v: string[]) { calls.push(["in", c, [...v].sort()]); return q; }, or(s: string) { calls.push(["or", s]); return q; } };
  applyCorpFilter(q, a, { storeCol: "store_id", dateCol: "d", dateKind: "day" });
  assertEquals(calls, [["in", "store_id", [A1, A2]]]);
});
Deno.test("storeIdsAt: 制限なしは null／期間の情報が無ければ storeIds のまま", () => {
  assertEquals(storeIdsAt(NO_CORP_RESTRICTION, "2026-11-01"), null);
  assertEquals(storeIdsAt({ corporationIds: [CORP_A], storeIds: [A1] }, "2026-11-01"), [A1]);
});
