// deno test --allow-env shop_test.ts
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { cleanHours, cleanOwn, cleanShop, handle } from "./core.ts";
import { compare, EMPTY_OWN, flat, hoursSame, hoursText, jobView, letterOf, nameNote, pushOf, couponNotes, planView, yearEnd, couponPush, couponView } from "./media.ts";

const WD = ["mon", "tue", "wed", "thu", "fri"], band = (days: string[], open: string, close: string, food = "", drink = "") => ({ days, open, close, food, drink, name: "" });
const SHOP = cleanShop({ official_name: "見本の店 本店", address: "東京都港区見本1-2-3", building: "見本ビル 2F", tel: "03-0000-0000", site_url: "https://example.com/", hours: [band(WD, "11:30", "14:00"), band(WD, "16:00", "24:00", "23:00")] });

Deno.test("営業時間: 同じ時間の曜日をまとめ、昼と夜を1行にする", () => {
  assertEquals(hoursText(SHOP.hours), "月・火・水・木・金 11:30〜14:00、16:00〜24:00（料理L.O. 23:00）");
  assertEquals(hoursText([]), "");
});
Deno.test("営業時間の見くらべ: 帯の分け方の違いは同じ、空のL.O.は比べない、祝前日は書いてあるときだけ", () => {
  const w = [band(WD, "16:00", "24:00", "23:00")];
  assert(hoursSame(w, WD.map((d) => band([d], "16:00", "24:00", "23:00", "23:30"))));
  assert(!hoursSame(w, [band(WD, "16:00", "24:00", "22:00")])); assert(!hoursSame(w, [band([...WD, "sat"], "16:00", "24:00", "23:00")]));
  assert(!hoursSame([...w, band(["mon"], "11:30", "14:00")], w));
  assert(hoursSame([...w, band(["prehol"], "16:00", "24:00", "23:00")], w)); assert(!hoursSame([...w, band(["prehol"], "16:00", "25:00")], w)); assert(hoursSame(w, [...w, band(["prehol"], "16:00", "25:00")]));
});
Deno.test("営業時間: 重なり・逆・形の違い・曜日なしは断る", () => {
  for (const [xs, m] of [[[band(["mon"], "11:00", "15:00"), band(["mon"], "14:00", "20:00")], "重なって"], [[band(["mon"], "16:00", "01:00")], "閉店が"], [[band(["mon"], "9:00", "20:00")], "の形"],
    [[band([], "10:00", "20:00")], "曜日"], [[band(["mon"], "10:00", "20:00", "21:00")], "ラストオーダー"], [[band(["mon"], "10:00", "30:00")], "の形"]] as [any[], string][]) assertThrows(() => cleanHours(xs), Error, m);
  assertEquals(cleanHours([band(["fri"], "16:00", "25:00", "24:00")])[0].close, "25:00");
});
Deno.test("入力の点検", () => {
  assertThrows(() => cleanShop({}), Error, "正式な店名");
  for (const [k, v] of [["postal_code", "1080023"], ["tel", "0300000000"], ["site_url", "javascript:alert(1)"]]) assertThrows(() => cleanShop({ official_name: "a", [k]: v }), Error, "形で");
  assertThrows(() => cleanOwn({ google: {} }), Error, "準備中");
  assertThrows(() => cleanOwn({ gnavi: { name: "あ".repeat(101) } }), Error, "100字");
});
Deno.test("見くらべ: 書き方だけの違いは同じ、空の登録は比べない、読んでいなければ unread", () => {
  assertEquals(flat("address", "東京都港区見本１丁目２−３ 見本ビル ２Ｆ"), flat("address", "東京都港区見本1-2-3見本ビル2F"));
  assert(flat("address", "東京都港区見本1-2-3") !== flat("address", "東京都港区見本1-2-4"));
  assert(flat("address", "東京都港区見本1-23") !== flat("address", "東京都港区見本12-3"));
  assertEquals(flat("tel", "０３−００００−００００"), flat("tel", "03-0000-0000"));
  const now = { name: "見本の店　本店", address: "東京都港区見本１−２−３ 見本ビル2F", tel: "03-0000-1111", access: "駅から3分", site_url: "http://www.example.com" };
  const st = Object.fromEntries(compare("tabelog", SHOP, EMPTY_OWN, now).map((i) => [i.key, i.state]));
  assertEquals(st, { name: "same", address: "same", tel: "diff", hours: "unread", access: "unset", site_url: "same", pr_title: "unset", pr_body: "unset" });
  assertEquals(compare("tabelog", SHOP, EMPTY_OWN, { hours: SHOP.hours }).find((i) => i.key === "hours")!.state, "same");
  const dr = { ...SHOP, hours: [band(WD, "16:00", "24:00", "23:00", "23:30")] }, no = { hours: [band(WD, "16:00", "24:00", "23:00")] }, hs = (m: string) => compare(m, dr, EMPTY_OWN, no).find((i) => i.key === "hours")!;
  assertEquals([hs("retty").state, hs("tabelog").state], ["same", "diff"]); assert(!hs("retty").want.includes("飲み物"));
  assert(compare("retty", SHOP, EMPTY_OWN, null).every((i) => i.state === (i.key.startsWith("pr_") ? "unset" : "unread"))); // 紹介文は登録が空なので、比べない
});
Deno.test("媒体ごとの店名は、共通より優先。正式名がくずれたら知らせる", () => {
  const own = { ...EMPTY_OWN, name: "焼鳥 見本の店 本店", access: "駅前" };
  const x = compare("gnavi", { ...SHOP, access: "駅から5分" }, own, null);
  assertEquals([x.find((i) => i.key === "name")!.want, x.find((i) => i.key === "access")!.want], ["焼鳥 見本の店 本店", "駅前"]);
  assertEquals(nameNote(SHOP, own), "");
  assert(nameNote(SHOP, { ...own, name: "見本の田町店" }).includes("正式な店名"));
});
Deno.test("依頼文: 担当営業に頼む欄で、違う物だけ", () => {
  const t = letterOf("hotpepper", SHOP, compare("hotpepper", SHOP, EMPTY_OWN, { name: "違う店", address: "東京都港区見本1-2-3 見本ビル2F", access: "x", tel: "03-0000-0000" }));
  assert(t.includes("■ 店名") && t.includes("変更後：見本の店 本店") && !t.includes("■ 住所") && !t.includes("行き方"));
  assertEquals(letterOf("tabelog", SHOP, compare("tabelog", SHOP, EMPTY_OWN, { name: "違う店" })), "");
});

// ---- 権限と保存（にせのデータベース）----
const B1 = "00000000-0000-4000-8000-000000000001", B2 = "00000000-0000-4000-8000-000000000002";
function fake(rpcReturn: any = 2) {
  const T: Record<string, any[]> = {
    stores: [{ id: "s1", name: "一号", corporation_id: "k1", is_active: true, sort_order: 1 }, { id: "s2", name: "二号", corporation_id: "k2", is_active: true, sort_order: 2 }],
    shukyaku_brands: [{ id: B1, store_id: "s1", name: "見本", customer_name: "見本の店", sort_order: 0, is_active: true }, { id: B2, store_id: "s2", name: "別", customer_name: "別の店", sort_order: 0, is_active: true }],
    shp_shops: [{ brand_id: B1, ...SHOP, version: 1, updated_at: "2026-12-26T00:00:00Z" }], shp_media: [], shp_current: [{ brand_id: B1, media: "tabelog", fields: { name: "ちがう" }, read_at: "2026-12-26T00:00:00Z" }],
    crs_media_unused: [{ brand_id: B1, media: "hotpepper", used: false }], shp_log: [], users: [], crs_media_accounts: [{ id: "a1", brand_id: B1, media: "tabelog", is_active: true }, { id: "a2", brand_id: B1, media: "gnavi", is_active: true }, { id: "a9", brand_id: B2, media: "tabelog", is_active: true }], crs_push_jobs: [{ account_id: "a1", kind: "shop_update", status: "failed", changes: { hours: [] }, error_kind: "changed" }], corporations: [], store_corporation_assignments: [], store_corporations: [],
  }, calls: any[] = [];
  const from = (t: string) => { let rows = [...(T[t] ?? [])]; const q: any = { select: () => q, order: () => q, limit: () => q, eq: (k: string, v: any) => { rows = rows.filter((r) => r[k] === v); return q; }, in: (k: string, v: any[]) => { rows = rows.filter((r) => v.includes(r[k])); return q; }, is: () => q, not: () => q, lte: () => q, neq: () => q, or: () => q, gte: () => q, then: (f: any) => f({ data: rows, error: null }) }; return q; };
  return { sb: { from, rpc: (n: string, a: any) => { calls.push([n, a]); return Promise.resolve({ data: rpcReturn, error: null }); } } as any, calls, T };
}
const who = (admin: boolean) => ({ id: "u1", admin, master: false, storeIds: ["s1"], corpIds: admin ? ["k1"] : [] });
Deno.test("自分の店だけが見える。載せていない媒体は出ない", async () => {
  const r: any = await handle(fake().sb, who(false), { action: "list" });
  assertEquals(r.shops.map((s: any) => s.brandId), [B1]); assertEquals(r.canEdit, false);
  assertEquals(r.shops[0].media.map((m: any) => [m.media, m.diff]), [["tabelog", 1], ["gnavi", 0], ["retty", 0]]);
  await assertRejects(() => handle(fake().sb, who(true), { action: "get", brandId: B2 }), Error, "操作できません");
});
Deno.test("保存は本部・社長だけ。先に直されていたら断る。依頼した人の番号で残す", async () => {
  const b = { action: "save", brandId: B1, version: 1, shop: SHOP, media: { gnavi: { name: "焼鳥 見本の店 本店" } } }, f = fake();
  await assertRejects(() => handle(f.sb, who(false), b), Error, "社長・本部だけ"); assertEquals(f.calls.length, 0);
  await handle(f.sb, who(true), b);
  assertEquals([f.calls[0][0], f.calls[0][1].p_user, f.calls[0][1].p_media.gnavi], ["shp_save", "u1", { name: "焼鳥 見本の店 本店", name_before: "", name_after: "", access: "" }]);
  await assertRejects(() => handle(fake(null).sb, who(true), b), Error, "先に直しました");
  await assertRejects(() => handle(f.sb, who(true), { ...b, brandId: B2 }), Error, "操作できません");
});

Deno.test("媒体に入れる中身: 自動で直せて、違う項目だけ。空の登録・読んでいない媒体・ホットペッパーは入れない", () => {
  const now = { name: "ちがう", hours: [], access: "駅から3分", site_url: "https://old.example/" };
  assertEquals(pushOf("tabelog", SHOP, EMPTY_OWN, now), { changes: { hours: SHOP.hours, site_url: "https://example.com/" }, expected: { hours: [[]], site_url: ["https://old.example/"] } });
  assertEquals(pushOf("tabelog", SHOP, EMPTY_OWN, null), null); assertEquals(pushOf("hotpepper", SHOP, EMPTY_OWN, now), null);
  assertEquals(Object.keys(pushOf("retty", SHOP, EMPTY_OWN, { ...now, tel: "1", address: "x" })!.changes), ["hours"]);
  assertEquals([jobView({ status: "done", result: { verified: false }, changes: { access: "x" } })!.state, jobView({ status: "done", result: { verified: true }, changes: {} })!.state, jobView(null)], ["failed", "done", null]);
});
Deno.test("保存して媒体に入れる: 自分の看板の分だけ、違う媒体だけ。店長は頼めない", async () => {
  const f = fake(); (f as any).sb.from("x");
  const r: any = await handle(f.sb, who(true), { action: "save", brandId: B1, version: 1, shop: SHOP, media: {}, push: true });
  const p = f.calls.filter((x) => x[0] === "shp_push"); // にせの今の内容は店名だけなので、自動で直せる違いは無い
  assertEquals([p.length, r.pushed], [0, []]);
  assertEquals(r.media.find((m: any) => m.media === "tabelog").job.state, "failed"); assert(r.media.find((m: any) => m.media === "tabelog").job.message.includes("先に内容が変わって")); assertEquals(r.media.find((m: any) => m.media === "retty").linked, false);
  const g = fake(); g.T.shp_current = [{ brand_id: B1, media: "tabelog", fields: { site_url: "https://old.example/" }, read_at: "2026-12-26T00:00:00Z" }];
  const r2: any = await handle(g.sb, who(true), { action: "push", brandId: B1 });
  assertEquals(g.calls.map((x) => [x[0], x[1].p_user, x[1].p_items]), [["shp_push", "u1", [{ account_id: "a1", changes: { site_url: "https://example.com/" }, expected: { site_url: ["https://old.example/"] } }]]]); assertEquals(r2.pushed, ["食べログ"]);
  for (const action of ["push", "read"]) await assertRejects(() => handle(g.sb, who(false), { action, brandId: B1 }), Error, "社長・本部だけ");
  await handle(g.sb, who(true), { action: "read", brandId: B1 }); assertEquals(g.calls.at(-1), ["shp_request_read", { p_accounts: ["a1", "a2"], p_user: "u1" }]);
});

Deno.test("紹介文: 媒体ごとの文だけを比べる。送られてこなければ残し、字数を点検する", () => {
  const own = { ...EMPTY_OWN, pr_title: "駅から3分の店" };
  const x = Object.fromEntries(compare("tabelog", SHOP, own, { pr_title: "駅から３分の店", pr_body: "今の文" }).map((i) => [i.key, i.state]));
  assertEquals([x.pr_title, x.pr_body], ["same", "unset"]);
  assertEquals("pr_title" in cleanOwn({ tabelog: { name: "" } }).tabelog, false);
  assertEquals(cleanOwn({ tabelog: { pr_title: "あ\r\n".repeat(45), pr_body: "" } }).tabelog.pr_body, "");
  assertThrows(() => cleanOwn({ tabelog: { pr_title: "あ".repeat(46) } }), Error, "45字まで"); assertThrows(() => cleanOwn({ retty: { pr_title: "あ".repeat(41) } }), Error, "40字まで");
});
Deno.test("紹介文: 食べログと Retty は自動で入れる。ぐるなびは入れない", () => {
  const own = { ...EMPTY_OWN, pr_title: "新しい見出し", pr_body: "新しい文" }, now = { pr_title: "前の見出し", pr_body: "前の文" };
  for (const m of ["tabelog", "retty"]) { const p = pushOf(m, SHOP, own, now)!; assertEquals([p.changes.pr_title, p.changes.pr_body, p.expected.pr_body], ["新しい見出し", "新しい文", ["前の文"]]); }
  assertEquals(pushOf("gnavi", SHOP, own, now), null);
  assertEquals(pushOf("retty", SHOP, { ...EMPTY_OWN, pr_title: "", pr_body: "" }, now), null);
});
Deno.test("クーポン: 期限と、年末の言葉の印。予定は読める文にする", () => {
  const c = { id: "7", no: "1", content: "飲み放題", terms: "", when: "", note: "", until: "2026-12-31", renew: true, shown: true, expired: false };
  assertEquals(couponNotes(c, "2026-12-27"), []); assertEquals(couponNotes({ ...c, renew: false }, "2026-12-27"), ["もうすぐ期限"]);
  assertEquals(couponNotes({ ...c, until: "2026年11月9日～2026年11月30日まで", shown: false }, "2026-12-27"), ["期限切れ", "お客様には出ていません"]); assertEquals(couponNotes({ ...c, until: "", renew: false }, "2026-12-27"), []);
  assertEquals(["12/5~12/30は+550円", "忘年会にも", "お1人様2/12", "２/12から"].map(yearEnd), [true, true, false, false]);
  assertEquals(planView([{ run_on: "2027-01-01", changes: { coupons: [{ id: "7", set: { note: "" } }], pr_body: "新しい文" } }], { coupons: [c] })[0].lines, [{ key: "coupon.7.note", label: "クーポン「飲み放題」の備考", to: "" }, { key: "pr_body", label: "紹介文", to: "新しい文" }]);
});

Deno.test("クーポンを直す: 変わった欄だけ頼む。字数・改行・空の内容は断る。入るまでは直した文を見せる", async () => {
  const c = { id: "7", no: "1", content: "飲み放題", terms: "2名から", when: "予約時", note: "12/30まで", until: "", renew: false, shown: true, expired: false };
  assertEquals(couponPush("tabelog", c, c, { content: "飲み放題", terms: "2名から", note: "" }), { changes: { coupons: [{ id: "7", set: { note: "" } }] }, expected: { coupons: [[{ id: "7", set: { note: "12/30まで" } }]] } });
  assertEquals(couponPush("tabelog", c, c, { ...c }), null);
  for (const [set, m] of [[{ content: " " }, "入れて"], [{ note: "あ".repeat(81) }, "80字まで"], [{ terms: "a\nb" }, "改行"]] as [any, string][]) assert(String(couponPush("tabelog", c, c, set)).includes(m));
  const v = couponView({ coupons: [c] }, "2026-12-27", [{ changes: { coupons: [{ id: "7", set: { note: "一" } }] } }, { changes: { coupons: [{ id: "7", set: { note: "二" } }] } }])![0];
  assertEquals([v.note, v.busy, v.terms], ["二", true, "2名から"]);
  assertEquals((couponPush("tabelog", c, v, { note: "12/30まで" }) as any).changes.coupons[0].set, { note: "12/30まで" }); // 待っている直しを元に戻すのも、直し
  const f = fake(); f.T.shp_current = [{ brand_id: B1, media: "tabelog", fields: { coupons: [c] }, read_at: "2026-12-26T00:00:00Z" }];
  const b = { action: "coupon", brandId: B1, media: "tabelog", couponId: "7", set: { note: "" } };
  const r: any = await handle(f.sb, who(true), b);
  assertEquals([r.pushed, f.calls[0][0], f.calls[0][1].p_items[0].account_id, f.calls[0][1].p_items[0].keep], [["食べログ"], "shp_push", "a1", true]);
  await assertRejects(() => handle(f.sb, who(false), b), Error, "社長・本部だけ"); await assertRejects(() => handle(f.sb, who(true), { ...b, media: "gnavi" }), Error, "まだ画面から"); await assertRejects(() => handle(f.sb, who(true), { ...b, couponId: "8" }), Error, "見つかりません");
  await assertRejects(() => handle(f.sb, who(true), { ...b, brandId: B2 }), Error, "操作できません"); assertEquals(f.calls.length, 1);
});
