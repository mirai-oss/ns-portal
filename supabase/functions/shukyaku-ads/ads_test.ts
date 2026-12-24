// deno test --allow-env --allow-net=example.invalid supabase/functions/shukyaku-ads/ads_test.ts
// 二重に足さない・店長や別の法人に費用が出ない・表に無い名前が消えない・手入力の保存の断り方 を、作り物のデータで確かめる
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { callerOf, type Caller } from "../_shared/gbp.ts";
import { handle } from "./index.ts";
import { buildAds, effectValues } from "./logic.ts";

const S1 = "11111111-1111-4111-8111-111111111111", S2 = "22222222-2222-4222-8222-222222222222";
const B1 = "b1111111-1111-4111-8111-111111111111", B2 = "b2222222-2222-4222-8222-222222222222";
const C1 = "c1111111-1111-4111-8111-111111111111", C2 = "c2222222-2222-4222-8222-222222222222";
const M1 = "a1111111-1111-4111-8111-111111111111", M2 = "a2222222-2222-4222-8222-222222222222";
const stores = [{ id: S1, name: "テスト店", corporationId: C1, sortOrder: 1 }];
const brands = [{ id: B1, store_id: S1, name: "主", ad_brand_name: "", is_active: true, sort_order: 0 }, { id: B2, store_id: S1, name: "副", ad_brand_name: "副 テスト", is_active: true, sort_order: 1 }];
const medias = [{ id: M1, corporation_id: null, name: "食べログ", kind: "gourmet", connect: "password", has_net_reservation: true, sort_order: 1, is_active: true },
  { id: M2, corporation_id: C2, name: "よその媒体", kind: "other", connect: "none", has_net_reservation: false, sort_order: 2, is_active: true }];
const aliases = [{ media_id: M1, source: "pl", raw: "食べログ", brand_name_hint: "", channel_kind: null }, { media_id: M1, source: "ad", raw: "食べログ", brand_name_hint: "", channel_kind: null },
  { media_id: M1, source: "rsv_tabelog", raw: "食べログネット予約", brand_name_hint: "", channel_kind: "net" }];
const raw = () => ({
  pl: [{ id: "p1", ym: "2026-10", store_id: S1, source: "自動｜請求書", raw: "食べログ　外部連携:abc", amount: 100, brand_id: null },
    { id: "p2", ym: "2026-10", store_id: S1, source: "自動｜請求書", raw: "知らない名前", amount: 7, brand_id: B2 }],
  ad: [{ ym: "2026-10", store_id: S1, brand_name: "副 テスト", raw: "食べログ", source: "手入力", amount: 110 },
    { ym: "2026-09", store_id: S1, brand_name: "", raw: "食べログ", source: "移行", amount: 50 },
    { ym: "2026-09", store_id: S1, brand_name: "", raw: "よその媒体", source: "移行", amount: 3 }],
  effects: [{ ym: "2026-09", store_id: S1, brand_name: "", raw: "食べログ", access_count: 0, net_groups: 4, net_people: 9, tel_count: 2 }],
  rsv: [{ ym: "2026-10", store_id: S1, source: "tabelog_note", account: "副 テスト", raw: "食べログネット予約", cancelled: false, groups: 3, people: 8 },
    { ym: "2026-10", store_id: S1, source: "tabelog_note", account: "副 テスト", raw: "食べログネット予約", cancelled: true, groups: 1, people: 2 },
    { ym: "2026-10", store_id: S1, source: "tabelog_note", account: "副 テスト", raw: "謎の受付", cancelled: false, groups: 5, people: 5 }],
  books: [{ store_id: S1, source: "tabelog_note", account: "副 テスト", first_visit: "2026-10-02" }],
  excluded: [],
});
const build = (showCost = true) => buildAds({ raw: raw() as any, stores, brands, medias, aliases, thisMonth: "2026-12", from: "2026-09", to: "2026-10", showCost });

Deno.test("PLがある月×店×媒体は手入力を足さない。手入力の額は別に見せる", () => {
  const oct = build().rows.filter((r) => r.ym === "2026-10" && r.mediaId === M1);
  assertEquals(oct.reduce((a, r) => a + (r.cost ?? 0), 0), 100);
  assertEquals(oct.reduce((a, r) => a + (r.costManual ?? 0), 0), 110);
  assertEquals(build().rows.find((r) => r.ym === "2026-09" && r.mediaId === M1)!.cost, 50);
});
Deno.test("表に無い名前・よその法人の媒体は未分類として残る", () => {
  const out = build();
  assertEquals(out.unmapped.map((u) => u.raw).sort(), ["よその媒体", "知らない名前", "謎の受付"].sort());
  assertEquals(out.rows.filter((r) => !r.mediaId).reduce((a, r) => a + (r.cost ?? 0), 0), 10);
});
Deno.test("予約帳がある月は予約帳、無い月は手入力", () => {
  const out = build();
  const oct = out.rows.find((r) => r.ym === "2026-10" && r.brandId === B2 && r.mediaId === M1)!;
  assertEquals([oct.netGroups, oct.netPeople, oct.cancels, oct.netSource], [3, 8, 1, "予約帳"]);
  const sep = out.rows.find((r) => r.ym === "2026-09" && r.brandId === B1 && r.mediaId === M1)!;
  assertEquals([sep.netGroups, sep.netSource, sep.access, sep.tel], [4, "手入力", null, 2]);
});
Deno.test("店長向けは費用が一切出ない", () => {
  const out = build(false);
  assert(out.rows.every((r) => r.cost === null && r.costSource === null && r.costManual === undefined && r.pl === undefined));
  assert(!JSON.stringify(out).includes('"amount"'));
});
Deno.test("ad_sales_save に渡す値は、変えた項目だけ差し替える", () => {
  const v = effectValues({ access_count: 5, net_groups: 4, net_people: 9, tel_count: 2, total_sales: 1000, acquisition_fee: 3 }, { access: "8", tel: "" });
  assertEquals(v, { access: "8", netGrp: "4", netPpl: "9", tel: "0", totGrp: "0", totPpl: "0", totSales: "1000", fee: "3" });
});

Deno.test("外販は、ネット予約と分けて数える。取消は数えない", () => {
  const G = { ...medias[0], id: "gg", name: "Ring-style", kind: "gaihan", has_net_reservation: false, corporation_id: null };
  const v = { ym: "2026-10", store_id: S1, source: "dinii", account: "台帳", raw: "Ring-style" };
  const out = buildAds({
    raw: { pl: [], ad: [], effects: [], excluded: [], books: [{ store_id: S1, source: "dinii", account: "台帳", first_visit: "2026-07-01" }],
      rsv: [{ ...v, cancelled: false, groups: 5, people: 12 }, { ...v, cancelled: true, groups: 2, people: 4 }] },
    stores: [{ id: S1, name: "テスト店", corporationId: C1, sortOrder: 1 }], brands: brands.filter((b) => b.store_id === S1), medias: [G],
    aliases: [{ media_id: "gg", source: "rsv_dinii", raw: "Ring-style", brand_name_hint: "", channel_kind: "gaihan" }],
    thisMonth: "2026-12", from: "2026-10", to: "2026-10", showCost: true,
  });
  assertEquals(out.rows.map((r) => [r.mediaName, r.gaihanGroups, r.gaihanPeople, r.netGroups, r.cancels]), [["Ring-style", 5, 12, null, null]]);
  assertEquals(out.unmapped, []);
});

// ---- 権限と保存の断り方（DBは作り物）----
function fakeSb(tables: Record<string, any[]>) {
  const from = (t: string) => {
    let rows = [...(tables[t] ?? [])];
    const q: any = {
      select: () => q, order: () => q, limit: () => q, lte: () => q, gte: () => q, or: () => q,
      eq: (k: string, v: any) => (rows = rows.filter((r) => r[k] === v), q), in: (k: string, v: any[]) => (rows = rows.filter((r) => v.includes(r[k])), q),
      is: (k: string, v: any) => (rows = rows.filter((r) => (r[k] ?? null) === v), q), like: (k: string, v: string) => (rows = rows.filter((r) => String(r[k]).startsWith(v.replace("%", ""))), q),
      maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }), insert: () => q, upsert: () => q, delete: () => q,
      then: (f: any) => f({ data: rows, error: null }),
    };
    return q;
  };
  const rpc = (fn: string) => Promise.resolve({ data: fn === "_ad_store" ? S1 : raw(), error: null });
  return { from, rpc } as any;
}
const db = (extra: Record<string, any[]> = {}) => fakeSb({
  stores: [{ id: S1, name: "テスト店", corporation_id: C1, is_active: true, sort_order: 1 }, { id: S2, name: "よその店", corporation_id: C2, is_active: true, sort_order: 2 }],
  corporations: [{ id: C1 }, { id: C2 }], shukyaku_brands: brands, shukyaku_media: medias, shukyaku_media_alias: aliases,
  users: ["CEO", "HQ", "TENCHO", "STAFF", "TEAM"].map((r) => ({ id: r, role: r, is_active: true, is_master: false })),
  user_corporations: [{ user_id: "HQ", corporation_id: C2 }, { user_id: "CEO", corporation_id: C1 }],
  user_stores: [{ user_id: "TENCHO", store_id: S1 }],
  pl_entries: [{ id: "p", store_id: S1, year_month: "2026-10", item: "広告宣伝費", deleted_at: null, source: "自動｜請求書", sub_item: "食べログ" }],
  ad_costs: [], ad_effects: [], ...extra,
});
const req = new Request("http://x", { method: "POST", headers: { Authorization: "Bearer test" } });
const run = async (uid: string, body: Record<string, unknown>, extra = {}) => {
  const sb = db(extra); const c: Caller = await callerOf(sb, uid); return await handle(req, sb, c, body);
};
const ads = { action: "ads", from: "2026-09", to: "2026-10" };

Deno.test("アルバイト・チーム長は403", async () => {
  for (const u of ["STAFF", "TEAM"]) await assertRejects(() => run(u, ads), Error, "この機能は");
});
Deno.test("別の法人の本部・よその店長は、このお店を見られない・保存できない", async () => {
  await assertRejects(() => run("HQ", { ...ads, storeId: S1 }), Error, "このお店は操作できません");
  await assertRejects(() => run("HQ", { ...ads, brandId: B1 }), Error, "この看板は操作できません");
  await assertRejects(() => run("TENCHO", { ...ads, storeId: S2 }), Error, "このお店は操作できません");
  await assertRejects(() => run("HQ", { action: "ads_save_cost", storeId: S1, ym: "2026-09", mediaId: M1, brandId: B1, cost: 1 }), Error, "このお店は操作できません");
  await assertRejects(() => run("HQ", { action: "cost_brand_set", plEntryId: S1, brandId: B1 }, { pl_entries: [{ id: S1, store_id: S1, item: "広告宣伝費", deleted_at: null, source: "自動｜請求書" }] }), Error, "この費用は操作できません");
});
Deno.test("店長には費用が返らず、費用の保存・媒体の変更はできない", async () => {
  const out: any = await run("TENCHO", ads);
  assert(out.showCost === false && out.rows.length > 0 && out.rows.every((r: any) => r.cost === null && !r.pl && r.costManual === undefined));
  await assertRejects(() => run("TENCHO", { action: "ads_save_cost", storeId: S1, ym: "2026-09", mediaId: M1, brandId: B1, cost: 1 }), Error, "社長・本部だけ");
  await assertRejects(() => run("TENCHO", { action: "media_save", name: "x" }), Error, "社長・本部だけ");
});
Deno.test("マスターでない人は、共通の媒体と名前の割り当てを変えられない。よその法人の媒体は見えない", async () => {
  await assertRejects(() => run("CEO", { action: "media_save", id: M1, name: "食べログ" }), Error, "共通のもの");
  await assertRejects(() => run("CEO", { action: "alias_save", source: "pl", raw: "x", mediaId: M1 }), Error, "マスターだけ");
  assertEquals(((await run("CEO", { action: "medias" })) as any).medias.map((m: any) => m.name), ["食べログ"]);
});
Deno.test("請求書の費用がある月×店×媒体、内訳が複数ある月、請求書から入った行には、手入力しない", async () => {
  const b = { action: "ads_save_cost", storeId: S1, mediaId: M1, brandId: B1, cost: 1 };
  await assertRejects(() => run("CEO", { ...b, ym: "2026-10" }), Error, "請求書から費用が入っています");
  const row = (plan: string, source: string) => ({ store_id: S1, brand_name: "", year_month: "2026-09", media_name: "食べログ", plan_name: plan, source });
  await assertRejects(() => run("CEO", { ...b, ym: "2026-09" }, { ad_costs: [row("A", "移行"), row("B", "移行")] }), Error, "内訳");
  await assertRejects(() => run("CEO", { ...b, ym: "2026-09" }, { ad_costs: [row("請求書", "請求書")] }), Error, "請求書から入ったもの");
});
Deno.test("保存は本人のログインで経営ダッシュボードの関数を呼ぶ。今ある行は同じプランに上書き", async () => {
  Deno.env.set("SUPABASE_URL", "http://example.invalid"); Deno.env.set("SUPABASE_ANON_KEY", "anon"); Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "svc");
  const calls: { url: string; body: any; auth: string | null }[] = [], orig = globalThis.fetch;
  globalThis.fetch = ((u: any, i: any) => { calls.push({ url: String(u), body: JSON.parse(i?.body ?? "null"), auth: new Headers(i?.headers).get("Authorization") }); return Promise.resolve(new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } })); }) as any;
  try {
    await run("CEO", { action: "ads_save_cost", storeId: S1, ym: "2026-09", mediaId: M1, brandId: B2, cost: "1,234" }, { ad_costs: [{ store_id: S1, brand_name: "副 テスト", year_month: "2026-09", media_name: "食べログ", plan_name: "松", source: "移行" }] });
    await run("TENCHO", { action: "ads_save_effect", storeId: S1, ym: "2026-09", mediaId: M1, brandId: B1, access: "12" }, { ad_effects: [{ store_id: S1, brand_name: "", year_month: "2026-09", media_name: "食べログ", net_groups: 4, total_sales: 99 }] });
  } finally { globalThis.fetch = orig; }
  const fee = calls.find((c) => c.url.endsWith("/rpc/ad_fee_save"))!, sales = calls.find((c) => c.url.endsWith("/rpc/ad_sales_save"))!;
  assertEquals([fee.body.p_store_name, fee.body.p_plan, fee.body.p_cost, fee.auth], ["副 テスト", "松", 1234, "Bearer test"]);
  assertEquals([sales.body.p_store_name, sales.body.p_values.access, sales.body.p_values.netGrp, sales.body.p_values.totSales], ["テスト店", "12", "4", "99"]);
});

// ---- 過去の月は、その月の会社で絞る ----
// テスト店は 2026-10-01 から C2（それより前は C1）。今日の会社は C2。
const moved = { store_corporation_periods: [{ store_id: S1, corporation_id: C2, valid_from: "2026-10-01", valid_to: null }] };
const months = (out: any) => [...new Set(out.rows.map((r: any) => r.ym))].sort();

Deno.test("会社が変わる前の月は、今の会社の本部には出ない。保存もできない", async () => {
  assertEquals(months(await run("HQ", ads, moved)), ["2026-10"]);
  await assertRejects(() => run("HQ", { action: "ads_save_cost", storeId: S1, ym: "2026-09", mediaId: M1, brandId: B1, cost: 1 }, moved), Error, "ほかの会社だった");
  await assertRejects(() => run("HQ", { action: "ads_save_effect", storeId: S1, ym: "2026-09", mediaId: M1, brandId: B1, access: "1" }, moved), Error, "ほかの会社だった");
  await assertRejects(() => run("HQ", { action: "cost_brand_set", plEntryId: S1, brandId: B1 }, { ...moved, pl_entries: [{ id: S1, store_id: S1, year_month: "2026-09", item: "広告宣伝費", deleted_at: null, source: "自動｜請求書" }] }), Error, "ほかの会社だった");
});
Deno.test("その店の担当（所属・チーム）とマスターは、前の月も見られる", async () => {
  assertEquals(months(await run("TENCHO", ads, moved)), ["2026-09", "2026-10"]);
  const team = { ...moved, users: [{ id: "HQ", role: "HQ", is_active: true, is_master: false, team_id: "T" }], team_stores: [{ team_id: "T", store_id: S1 }] };
  assertEquals(months(await run("HQ", ads, team)), ["2026-09", "2026-10"]);
  assertEquals(months(await run("M", ads, { ...moved, users: [{ id: "M", role: "CEO", is_active: true, is_master: true }] })), ["2026-09", "2026-10"]);
});
Deno.test("月の途中で変わった店は、その月の 1 日の会社（PL と同じ）", async () => {
  const mid = { store_corporation_periods: [{ store_id: S1, corporation_id: C2, valid_from: "2026-10-15", valid_to: null }, { store_id: S1, corporation_id: C1, valid_from: "2020-01-01", valid_to: "2026-10-14" }] };
  await assertRejects(() => run("HQ", { action: "ads_save_effect", storeId: S1, ym: "2026-10", mediaId: M1, brandId: B1, access: "1" }, mid), Error, "ほかの会社だった");
});
