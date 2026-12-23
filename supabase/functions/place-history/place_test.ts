// deno test --allow-env --allow-net=example.invalid supabase/functions/place-history/place_test.ts
// マスター以外は403・年表の切りそろえ・記録なしと0の区別 を、作り物のデータで確かめる
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "jsr:@std/assert@1";
import { serve } from "./index.ts";
import { changes, isDate, monthly, type Tenant, timeline } from "./logic.ts";

const S1 = "11111111-1111-4111-8111-111111111111", S2 = "22222222-2222-4222-8222-222222222222";
const tenant = (x: Partial<Tenant>): Tenant => ({ id: "t", place_id: "p", store_id: S1, label: null, corp_label: null, business_type: null, valid_from: null, valid_to: null, note: null, is_void: false, ...x });
const name = (id: string) => id === S1 ? "一号店" : "二号店";

function fakeSb(users: any[], writes: string[]) {
  const tables: Record<string, any[]> = { users, stores: [], corporations: [], places: [], place_tenants: [] };
  const from = (t: string) => {
    let rows = [...(tables[t] ?? [])];
    const q: any = {
      select: () => q, order: () => q, limit: () => q, lte: () => q, or: () => q, in: () => q,
      eq: (k: string, v: any) => (rows = rows.filter((r) => r[k] === v), q),
      maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }), single: () => Promise.resolve({ data: { id: "x" }, error: null }),
      insert: () => (writes.push(t), q), update: () => (writes.push(t), q),
      then: (a: any, b: any) => Promise.resolve({ data: rows, error: null }).then(a, b),
    };
    return q;
  };
  // トークンの中身の代わりに、真ん中の文字を利用者の id にする
  const auth = { getUser: (jwt: string) => Promise.resolve({ data: { user: { id: jwt.split(".")[1] } }, error: null }) };
  return { from, auth, rpc: () => { writes.push("rpc"); return Promise.resolve({ data: null, error: null }); } } as any;
}
const post = (uid: string | null, action: string) => new Request("http://x", {
  method: "POST", headers: uid ? { Authorization: `Bearer a.${uid}.b` } : {},
  body: JSON.stringify({ action, placeId: S1, id: S1, name: "x", label: "x", isMaster: true }),
});

Deno.test("マスター以外は、どの操作も403。何も読み書きしない", async () => {
  const users = ["CEO", "HQ", "TENCHO", "TEAM", "SHAIN", "STAFF"].map((r) => ({ id: r, role: r, is_active: true, is_master: false }));
  users.push({ id: "OFF", role: "CEO", is_active: false, is_master: true }, { id: "M", role: "CEO", is_active: true, is_master: true });
  const writes: string[] = [], sb = fakeSb(users, writes);
  for (const u of users.filter((x) => x.id !== "M")) {
    for (const action of ["list", "detail", "place_save", "tenant_save", "nazo"]) {
      const r = await serve(post(u.id, action), sb);
      assertEquals(r.status, 403, `${u.id} ${action}`);
      assertEquals(Object.keys(await r.json()).sort(), ["code", "error"]);
    }
  }
  assertEquals((await serve(post(null, "list"), sb)).status, 401);
  assertEquals(writes, []);
  assertEquals((await serve(post("M", "list"), sb)).status, 200);
});

Deno.test("会社の期間は、この物件にいた間だけに切りそろえる。2000-01-01 は「はじめから」", () => {
  const segs = timeline([tenant({ valid_to: "2026-12-31" }), tenant({ id: "u", store_id: S2, valid_from: "2027-01-01" }), tenant({ id: "v", is_void: true, label: "取り消し" })], name, {
    corp: [{ store_id: S1, name: "甲社", from: "2000-01-01", to: "2026-10-31" }, { store_id: S1, name: "乙社", from: "2026-11-01", to: null }, { store_id: S2, name: "丙社", from: "2000-01-01", to: null }],
  });
  assertEquals(segs.filter((s) => s.lane === "corp").map((s) => [s.name, s.from, s.to]),
    [["甲社", null, "2026-10-31"], ["乙社", "2026-11-01", "2026-12-31"], ["丙社", "2027-01-01", null]]);
  assertEquals(changes(segs).map((c) => [c.date, c.lane]), [["2026-11-01", "corp"], ["2027-01-01", "tenant"]]);
});

Deno.test("記録が始まった日は「変わった」にしない。出たあと空きの日は出す", () => {
  const segs = timeline([tenant({ valid_to: "2026-05-31" })], name, { operation: [{ store_id: S1, name: "直営", from: "2026-03-01", to: null }] });
  assertEquals(changes(segs).map((c) => [c.date, c.lane]), [["2026-06-01", "tenant"]]);
});

Deno.test("記録なし(null)と0を分ける。月の途中で出入りした月に印", () => {
  const raw = (ym: string, sales: number | null) => ({ store_id: S1, ym, sales, review_total: null, review_rating: null, review_inc: null, review_date: null });
  const out = monthly([raw("2026-01", null), raw("2026-02", 0), raw("2026-04", 5)], [{ ym: "2026-02", storeId: S1, cost: 3, netGroups: null, netPeople: null }],
    [tenant({ valid_to: "2026-04-15" })], name, "2026-01", "2026-04", "2026-12");
  assertEquals(out.months.map((m) => [m.ym, m.sales, m.cost, m.netGroups]), [["2026-02", 0, 3, null], ["2026-03", null, null, null], ["2026-04", 5, null, null]]);
  assertEquals(out.storeMonths.map((m) => m.partial), [false, false, true]);
});

Deno.test("日付の確かめ", () => {
  assert(isDate("2026-02-28"));
  for (const v of ["2026-02-30", "2026-13-01", "26-1-1", ""]) assert(!isDate(v), v);
});
