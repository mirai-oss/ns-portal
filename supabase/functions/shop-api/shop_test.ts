// deno test --allow-env shop_test.ts
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { cleanHours, cleanOwn, cleanShop, handle } from "./core.ts";
import { COUPON, emptyU, groupIds, guessPicks, guessU, linkOwn, look, pairUp, pickLost, pickVals } from "../../../media-fields.js";
import { hoursDiff, hoursStop, MEDIA } from "../../../shop-fields.js";
import { CAN, OPS } from "./coupons.ts";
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
Deno.test("紹介文: 食べログ・Retty・ぐるなびに自動で入れる。空なら触らない", () => {
  const own = { ...EMPTY_OWN, pr_title: "新しい見出し", pr_body: "新しい文" }, now = { pr_title: "前の見出し", pr_body: "前の文" };
  for (const m of ["tabelog", "retty", "gnavi"]) { const p = pushOf(m, SHOP, own, now)!; assertEquals([p.changes.pr_title, p.changes.pr_body, p.expected.pr_body], ["新しい見出し", "新しい文", ["前の文"]]); }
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

// ---- クーポンの台帳（media-fields.js・coupons.ts）----
const TBF = { show: "表示", host: "通常", content: "《特典弐ノ型》120分飲み放題999円", terms: "お通し+2品制/金土祝前日+550円", when: "予約時", seat: "利用可", note: "12/30まで", until: "2026-12-31", visit: "来店日も期限まで", renew: "する" };
const GNF = { show: "表示", kind: "通常クーポン", time: "ランチ&ディナー", content: "【其の弐】120分飲み放題999円", c1: "お通し+2品制", c2: "金土祝前日+500円", c3: "予約時", c4: "", c5: "", renew: "期間指定", start: "2026-11-01", until: "2099-11-30" };
const ledger = (f: any) => { const u = guessU(f), media: any = {}; for (const m in f) media[m] = linkOwn(u, m, "7", f[m]); return { u, media }; };
Deno.test("台帳: 結んだばかりでは、どの媒体も変わらない。統一の文を変えると、媒体だけの文にしていない欄だけが変わる", () => {
  const now: any = { tabelog: TBF, gnavi: GNF }, row: any = ledger(now);
  assertEquals(row.u.terms, ["お通し+2品制", "金土祝前日+550円"]); for (const m in now) assertEquals([m, look(row, m, now[m]).ch], [m, []]);
  row.u.title = "新しい内容"; row.u.terms[1] = "金土祝前日+660円"; row.u.seat = false;
  assertEquals([look(row, "tabelog", TBF).ch, look(row, "gnavi", GNF).ch], [["content", "terms", "seat"], []]);
  delete row.media.gnavi.own.content; assertEquals(look(row, "gnavi", GNF).ch, ["content"]);
  row.u.title = "あ".repeat(46); assertEquals([look(row, "gnavi", GNF).ng, look(row, "tabelog", TBF).ng], [["content"], []]);
  assertEquals(look(row, "tabelog", { ...TBF, until: "2027-01-31" }).ch.includes("until"), false); // 自動で延びた期限は、違いにしない
  assertEquals(guessU({ tabelog: { ...TBF, terms: "12/5~12/30は不可／他券併用不可" } }).terms, ["12/5~12/30は不可", "他券併用不可"]);
});
Deno.test("台帳: 食べログとぐるなびの同じクーポンを当てる。似ていない物は別々", () => {
  const t = (id: string, content: string) => ({ id, f: { content } }), p = pairUp([t("1", "《特典参ノ型》当日飛び込みOK！！お会計から15%OFF！"), t("2", "《特典伍ノ型》お祝いするならデザートプレートを１つ無料サービス♪"), t("3", "ハッピーアワー18時まで50円")], [t("a", "【~其の伍~】記憶に残る記念日サプライズプレートを１つ無料サービス♪"), t("b", "【毎日使える♪】お会計から15%OFF！！"), t("c", "【~其の壱~】全飲み放題コースが1000円OFF♪♪")]);
  assertEquals(p.map((x: any) => [x.tabelog?.id, x.gnavi?.id]), [["1", "b"], ["2", "a"], ["3", undefined], [undefined, "c"]]);
});
Deno.test("クーポンの保存: 入れてよい欄だけを頼む。権限・先に直された・字数・画面の変化で止める", async () => {
  const id = "00000000-0000-4000-8000-0000000000aa", row = ledger({ tabelog: TBF, gnavi: GNF });
  const mk = (x: any = {}) => { const f = fake({ id, version: 2 }); f.T.shp_coupons = [{ id, brand_id: B1, version: 1, ...structuredClone(row) }]; f.T.crs_push_jobs = x.jobs ?? []; f.T.shp_scheduled = [{ account_id: "a1", run_on: "2027-01-01", changes: { coupons: [{ id: "7", set: { note: "" } }] } }];
    f.T.shp_current = ["tabelog", "gnavi"].map((media) => ({ brand_id: B1, media, read_at: "2026-12-28T00:00:00Z", fields: { coupons: [{ id: "7", no: "1", f: media === "gnavi" ? GNF : TBF, courses: [["901", "コース"]] }], coupon_shape: x.shape ?? [] } })); return f; };
  const own = (m: string, o: any = {}) => ({ no: "7", own: { ...(row.media as any)[m].own, ...o } }), b: any = { action: "couponSave", brandId: B1, id, version: 1, u: { ...row.u, title: "新しい内容", seat: false }, media: { tabelog: own("tabelog"), gnavi: own("gnavi", { content: "ぐるなびの新しい文" }) }, push: true };
  const f = mk(), r: any = await handle(f.sb, who(true), b);
  assertEquals(r.pushed, ["食べログ", "ぐるなび"]); assertEquals(f.calls.map((x) => x[0]), ["shp_coupon_save", "shp_push"]);
  assertEquals(f.calls[1][1].p_items[1], { account_id: "a2", changes: { coupons: [{ id: "7", set: { content: "ぐるなびの新しい文" } }] }, expected: { coupons: [[{ id: "7", set: { content: GNF.content } }]] }, keep: true });
  assertEquals(f.calls[1][1].p_items.slice(0, 1), [{ account_id: "a1", changes: { coupons: [{ id: "7", set: { content: "新しい内容", seat: "利用不可" } }] }, expected: { coupons: [[{ id: "7", set: { content: TBF.content, seat: "利用可" } }]] }, keep: true }]);
  const saved = f.calls[0][1].p_media; assertEquals([saved.tabelog.vals.seat, saved.tabelog.base.seat, saved.gnavi.vals.content], ["利用不可", "利用可", "ぐるなびの新しい文"]);
  assertEquals([r.media.tabelog.coupons[0].plans, r.media.gnavi.can.includes("until"), r.media.tabelog.can], [[{ on: "2027-01-01", set: { note: "" } }], true, COUPON.tabelog.fields.filter((x: any) => !x.pick || CAN.tabelog.includes(x.k)).map((x: any) => x.k)]);
  const g = mk(); await handle(g.sb, who(true), { ...b, push: false }); assertEquals(g.calls.map((x) => x[0]), ["shp_coupon_save"]);
  for (const [x, who_, m, opt] of [[b, who(false), "社長・本部だけ", {}], [{ ...b, version: 9 }, who(true), "先に直しました", {}], [{ ...b, brandId: B2 }, who(true), "操作できません", {}], [b, who(true), "止めています", { shape: ["増えた"] }], [{ ...b, u: { ...b.u, title: "あ".repeat(81) } }, who(true), "クーポン内容を直して", {}],
    [{ ...b, media: { tabelog: { no: "8" } } }, who(true), "見つかりません", {}], [{ ...b, media: {} }, who(true), "結びついていません", {}], [{ ...b, media: { tabelog: own("tabelog", { show: "へん" }) } }, who(true), "選べない", {}]] as any[]) { const y = mk(opt); await assertRejects(() => handle(y.sb, who_, x), Error, m); assertEquals(y.calls.length, 0); }
  // 直している途中は、入れる内容で見せる。同じ内容をもう一度は頼まない
  const w = mk({ jobs: [{ account_id: "a1", kind: "shop_update", status: "queued", changes: { coupons: [{ id: "7", set: { content: "新しい内容", seat: "利用不可" } }] } }] }), r2: any = await handle(w.sb, who(true), b);
  assertEquals([r2.pushed.includes("食べログ"), r2.media.tabelog.coupons[0].busy, r2.media.tabelog.coupons[0].now.content], [false, true, "新しい内容"]);
  const old = { ...TBF, renew: "しない", until: "2025-11-30" }, e = ledger({ tabelog: old }) as any; e.u.title = "x"; assert(look(e, "tabelog", old).warn.includes("過ぎています")); e.u.until = "2099-01-31"; assertEquals(look(e, "tabelog", old).warn, "");
});

Deno.test("クーポンを新しく作る・消す・並べ替える: 開けた媒体だけ。枚数・字数・動いている仕事・見ていた順で止める", async () => {
  const id = "00000000-0000-4000-8000-0000000000aa", id2 = "00000000-0000-4000-8000-0000000000bb", keep = structuredClone(OPS);
  const mk = (x: any = {}) => { const f = fake(); f.sb.rpc = (n: string, a: any) => { f.calls.push([n, a]); return Promise.resolve({ data: n === "shp_coupon_save" ? { id, version: 1 } : n === "shp_coupon_op" ? (x.taken ? null : "job") : true, error: null }); };
    f.T.shp_coupons = x.rows ?? []; f.T.crs_push_jobs = x.jobs ?? []; f.T.shp_scheduled = []; const n = x.n ?? 2;
    f.T.shp_current = ["tabelog", "gnavi"].map((media) => ({ brand_id: B1, media, read_at: "2026-12-28T00:00:00Z", fields: { coupons: Array.from({ length: n }, (_, i) => ({ id: String(i + 1), no: String(i + 1), shown: true, expired: false, f: { ...(media === "gnavi" ? GNF : TBF), content: "元" + i }, courses: [] })), coupon_shape: x.shape ?? [] } })); return f; };
  const u = { title: "新しいクーポン", terms: ["併用不可"], present: "予約時", note: "", time: "lunch", seat: true, renew: true, until: "", sep: "/" }, add = { action: "couponSave", brandId: B1, version: 0, u, media: { tabelog: { no: "", own: { host: "幹事専用特典" } }, gnavi: { no: "", own: {} } }, push: true };
  try {
    OPS.tabelog = OPS.gnavi = [];
    { const f = mk(); await assertRejects(() => handle(f.sb, who(true), add), Error, "まだ準備中です"); await assertRejects(() => handle(f.sb, who(true), { action: "couponDelete", brandId: B1, items: [{ m: "tabelog", no: "1" }] }), Error, "まだ準備中です"); await assertRejects(() => handle(f.sb, who(true), { action: "couponSort", brandId: B1, orders: { tabelog: { ids: ["2", "1"], was: ["1", "2"] } } }), Error, "まだ準備中です"); assertEquals(f.calls, []); }
    OPS.tabelog = OPS.gnavi = ["new", "del", "order"];
    const f = mk(), r: any = await handle(f.sb, who(true), add); assertEquals([r.pushed, f.calls.map((x) => x[0])], [["食べログ", "ぐるなび"], ["shp_coupon_save", "shp_coupon_op", "shp_coupon_op"]]);
    assertEquals(f.calls[1][1], { p_account: "a1", p_changes: { op: "new", ref: id, set: { show: "表示", host: "幹事専用特典", content: "新しいクーポン", terms: "併用不可", when: "予約時", seat: "利用可", note: "", visit: "来店日も期限まで", renew: "する", courses: "" } }, p_expected: { ids: ["1", "2"] }, p_user: "u1" });
    assertEquals(f.calls[2][1].p_changes.set, { show: "表示", kind: "ランチクーポン", time: "ランチ", content: "新しいクーポン", c1: "併用不可", c2: "予約時", c3: "", c4: "", c5: "", renew: "自動更新", courses: "" }); assertEquals(f.calls[0][1].p_media.tabelog.no, "");
    { const g = mk(); await handle(g.sb, who(true), { ...add, push: false }); assertEquals(g.calls.map((x) => x[0]), ["shp_coupon_save"]); }
    for (const [x, m, o, w] of [[add, "社長・本部だけ", {}, who(false)], [add, "10枚まで", { n: 10 }], [{ ...add, media: { gnavi: { no: "", own: {} } } }, "6枚まで", { n: 6 }], [add, "止めています", { shape: ["増えた"] }], [{ ...add, u: { ...u, terms: [] } }, "利用条件を直して", {}], [{ ...add, u: { ...u, renew: false, until: "2099-01-31" }, media: { gnavi: { no: "", own: {} } } }, "2年先まで", {}]] as any[]) { const y = mk(o); await assertRejects(() => handle(y.sb, w ?? who(true), x), Error, m); assertEquals(y.calls, []); }
    // 途中で止まった分は、前に見ていた番号のまま頼み直す（2枚目を作らない）。動いている間は、もう一度頼まない
    const row = { id, brand_id: B1, version: 1, u, media: { tabelog: { no: "", own: {}, vals: {}, base: {} } } }, job = (o: any) => ({ account_id: "a1", kind: "shop_coupon", status: "failed", error: "わからない", created_at: "2026-12-28T00:00:00Z", changes: { op: "new", ref: id }, expected: { ids: ["1"] }, ...o }), redo = { ...add, id, version: 1, media: { tabelog: { no: "", own: {} } } };
    { const g = mk({ rows: [row], jobs: [job({})] }), z: any = await handle(g.sb, who(true), redo); assertEquals([g.calls[1][1].p_expected.ids, z.rows[0].making.tabelog], [["1"], { busy: false, error: "わからない" }]); }
    { const g = mk({ rows: [row], jobs: [job({ status: "running" })] }), z: any = await handle(g.sb, who(true), redo); assertEquals([g.calls.map((x) => x[0]), z.media.tabelog.working, z.rows[0].making.tabelog.busy], [["shp_coupon_save"], true, true]); }
    // 消す
    const del = { action: "couponDelete", brandId: B1, items: [{ m: "tabelog", no: "2" }] };
    { const g = mk(), z: any = await handle(g.sb, who(true), del); assertEquals([z.pushed, g.calls.length, g.calls[0][1].p_changes, g.calls[0][1].p_expected.f[0].content], [["食べログ"], 1, { op: "del", id: "2" }, "元1"]); }
    for (const [x, m, o, w] of [[del, "社長・本部だけ", {}, who(false)], [{ ...del, items: [{ m: "tabelog", no: "9" }] }, "見つかりません", {}], [del, "変更中", { jobs: [job({ status: "queued", changes: { op: "del", id: "2" } })] }], [{ ...del, items: [] }, "消す媒体", {}]] as any[]) { const y = mk(o); await assertRejects(() => handle(y.sb, w ?? who(true), x), Error, m); assertEquals(y.calls, []); }
    await assertRejects(() => handle(mk({ taken: true }).sb, who(true), del), Error, "途中です");
    { const g = mk({ rows: [row] }); await handle(g.sb, who(true), { ...del, items: [], id }); assertEquals(g.calls, [["shp_coupon_forget", { p_brand: B1, p_id: id, p_user: "u1" }]]); }
    // 並べ替え
    const sort = { action: "couponSort", brandId: B1, ids: [id2, id], orders: { tabelog: { ids: ["2", "1"], was: ["1", "2"] }, gnavi: { ids: ["1", "2"], was: ["1", "2"] } } };
    { const g = mk(), z: any = await handle(g.sb, who(true), sort); assertEquals([z.pushed, g.calls.map((x) => x[0]), g.calls[1][1].p_changes, g.calls[1][1].p_expected], [["食べログ"], ["shp_coupon_sort", "shp_coupon_op"], { op: "order", ids: ["2", "1"] }, { ids: ["1", "2"] }]); } // 同じ順の媒体には頼まない
    for (const [o, m] of [[{ ids: ["2", "1"], was: ["2", "1"] }, "先に変わって"], [{ ids: ["2", "2"], was: ["1", "2"] }, "形が正しく"], [{ ids: ["2"], was: ["1", "2"] }, "形が正しく"]] as any[]) { const y = mk(); await assertRejects(() => handle(y.sb, who(true), { ...sort, orders: { tabelog: o } }), Error, m); assertEquals(y.calls, []); }
  } finally { Object.assign(OPS, keep); }
});

Deno.test("ぐるなびの期限: 統一の「この日まで」が期間指定になる。開始日は今日から、もう始まっている物はそのまま。だめな日付は止める", async () => {
  const day = (n: number) => new Date(Date.now() + 9 * 36e5 + n * 864e5).toISOString().slice(0, 10), AUTO = { ...GNF, renew: "自動更新", start: "2026-03-13", until: day(33) }, HID = { ...GNF, renew: "表示しない", start: "", until: "" }, ON = { ...GNF, start: "2026-11-09", until: day(9) };
  const row = (now: any, x: any = {}, own: any = {}) => { const u = { ...guessU({ gnavi: now }), ...x }; return { u, media: { gnavi: { no: "1", own: { ...(linkOwn(guessU({ gnavi: now }), "gnavi", "1", now, undefined as any) as any).own, ...own } } } }; }, L = (now: any, x?: any, own?: any): any => look(row(now, x, own), "gnavi", now, undefined as any), D = ["renew", "start", "until"], pick = (l: any) => [l.ch.filter((k: string) => D.includes(k)), l.v.renew, l.v.start, l.v.until, l.warn];
  for (const n of [AUTO, HID, ON, { ...GNF, start: "2026-11-09", until: "2026-11-30" }]) assertEquals([L(n).ch, L(n).warn], [[], ""]); // 開いただけでは、何も変わらない
  const to = { renew: false, until: day(20) };
  assertEquals(pick(L(AUTO, to)), [D, "期間指定", day(0), day(20), ""]); assertEquals(pick(L(ON, to)), [["until"], "期間指定", "2026-11-09", day(20), ""]); assertEquals(pick(L(ON, { renew: true })), [["renew"], "自動更新", "2026-11-09", day(9), ""]);
  assertEquals(L({ ...AUTO, start: day(0) }, { renew: false, until: AUTO.until }).ch, D); // 日付がたまたま同じでも、両方入れる
  assertEquals(L(HID, to).ch, []); assertEquals(L(HID, to, { renew: undefined }).v.renew, "期間指定"); // 「表示しない」は、ぐるなびだけの内容なので、統一を変えても動かない
  assertEquals([L(AUTO, to, { start: day(5) }).v.start, L(ON, {}, { start: "2026-12-01" }).ch], [day(5), []]);
  for (const [x, own, w] of [[{ renew: false, until: day(-1) }, {}, "過ぎています"], [to, { start: day(25) }, "あとになっています"], [{ renew: false, until: day(60) }, { start: day(40) }, "29日先まで"], [{ renew: false, until: day(900) }, {}, "2年先まで"]] as any[]) assert(L(AUTO, x, own).warn.includes(w), w);
  assert(L(AUTO, { renew: false, until: "" }).ng.includes("until"));
  // 頼む中身: 媒体が自分で延ばす日付は、「見ていた内容」に入れない（月が変わって延びていても、止まらないように）
  const f = fake(); f.sb.rpc = (n: string, a: any) => { f.calls.push([n, a]); return Promise.resolve({ data: n === "shp_coupon_save" ? { id: "c", version: 1 } : true, error: null }); };
  f.T.shp_coupons = []; f.T.crs_push_jobs = []; f.T.shp_scheduled = []; f.T.shp_current = [{ brand_id: B1, media: "gnavi", read_at: "2026-12-28T00:00:00Z", fields: { coupons: [{ id: "1", no: "1", shown: true, f: AUTO, courses: [] }] } }];
  await handle(f.sb, who(true), { action: "couponSave", brandId: B1, version: 0, push: true, ...row(AUTO, to) }); const it = f.calls[1][1].p_items[0];
  assertEquals([it.changes.coupons[0].set, it.expected.coupons[0][0].set], [{ renew: "期間指定", start: day(0), until: day(20) }, { renew: "自動更新" }]);
});

Deno.test("使えるコース: 統一で選ぶと、媒体ごとの番号になる。今の順とコース管理に無いコースは残し、選べないコースは入れない", () => {
  const [K1, K2, K3] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`), it = (id: string, ok = true) => ({ id, name: "c" + id, ok });
  const px = { courses: [{ key: K1, name: "梅", price: 1, ids: { tabelog: "30", gnavi: "2" } }, { key: K2, name: "竹", price: 1, ids: { tabelog: "4", gnavi: "3" } }, { key: K3, name: "松", price: 1, ids: { gnavi: "9", tabelog: "50" } }], media: { tabelog: [it("30"), it("4"), it("50", false), it("700")], gnavi: ["2", "3", "9", "12"].map((x) => it(x)) } };
  const u = (...courses: string[]) => ({ ...emptyU(), courses });
  assertEquals([pickVals(emptyU(), "gnavi", { courses: "9,2" }, px), pickVals(u(K1, K2), "gnavi", { courses: "12,3" }, px), pickVals(u(K1, K2, K3), "tabelog", undefined, px), pickVals(u(), "tabelog", { courses: "30,700" }, px)], ["9,2", "12,3,2", "4,30", "700"]);
  assertEquals(pickVals(u(K3), "tabelog", { courses: "50" }, px), "50"); // 載せていないコースも、選んであれば残る
  assertEquals([pickLost(u(K1, K3), "tabelog", undefined, px), pickLost(emptyU(), "tabelog", undefined, px)], [["松"], []]);
  assertEquals(guessPicks({ tabelog: { courses: "4" }, gnavi: { courses: "3,2" } }, px), { keys: [K1, K2], mixed: true, any: true }); assertEquals(guessPicks({ tabelog: { courses: "4,700" }, gnavi: { courses: "3" } }, px).mixed, false);
  const row = (own: any, c: string[] | undefined) => ({ u: { ...guessU({ gnavi: GNF }), ...(c ? { courses: c } : {}) }, media: { gnavi: { no: "1", own } } }), now = { ...GNF, courses: "2" };
  assertEquals(look(row({}, undefined), "gnavi", now, px).ch.includes("courses"), false);
  const l: any = look(row({}, [K1, K2]), "gnavi", now, px); assertEquals([l.v.courses, l.ch.includes("courses"), l.own.includes("courses")], ["2,3", true, false]);
  assertEquals(look(row({ courses: "12" }, [K1]), "gnavi", now, px).own.includes("courses"), true);
  assert(look(row({ courses: "1,2,3,4,5,6" }, undefined), "gnavi", now, px).warn.includes("5つまで"));
  assertEquals((linkOwn(u(K1, K2), "gnavi", "1", now, px) as any).own.courses, "2"); // 結んだだけでは、媒体は変わらない
});
Deno.test("使えるコースの保存: 今月分と来月分は1つ、選べるコースだけ、許した媒体だけ", async () => {
  const [A, B, C] = ["a", "b", "c"].map((x) => `00000000-0000-4000-8000-0000000000${x}1`), keep = structuredClone(CAN), keepO = structuredClone(OPS);
  const c = (id: string, name: string, t: string, g: string, x: any = {}) => ({ id, name, price_in: 5500, family_id: null, apply_from: null, apply_to: null, sort_order: 0, brand_id: B1, status: "active", crs_media_listings: [["tabelog", t], ["gnavi", g]].filter((y) => y[1]).map(([media, media_course_id]) => ({ media, media_course_id, removed_at: null })), ...x });
  const mk = () => { const f = fake(); f.sb.rpc = (n: string, a: any) => { f.calls.push([n, a]); return Promise.resolve({ data: n === "shp_coupon_save" ? { id: C, version: 1 } : true, error: null }); };
    f.T.crs_push_jobs = []; f.T.shp_coupons = []; f.T.shp_scheduled = []; f.T.crs_courses = [c(B, "1月の梅", "30", "2", { family_id: A, apply_from: "2099-01-01" }), c(A, "梅", "30", "2", { family_id: A, apply_to: "2098-12-31" }), c(C, "終わった", "31", "", { apply_to: "2020-01-01" })];
    f.T.crs_media_current = [["a1", "30", true, "1"], ["a1", "31", true, "0"], ["a2", "2", true, null], ["a2", "7", true, null]].map(([account_id, media_course_id, listed, net]) => ({ account_id, media_course_id, listed, net, title: "コース" + media_course_id }));
    f.T.shp_current = ["tabelog", "gnavi"].map((media) => ({ brand_id: B1, media, read_at: "2026-12-28T00:00:00Z", fields: { coupons: [{ id: "7", no: "1", f: media === "gnavi" ? GNF : TBF, courses: media === "gnavi" ? [["course7", "x"]] : [["31", "y"]] }] } })); return f; };
  try {
    for (const m of ["tabelog", "gnavi"]) CAN[m] = CAN[m].filter((k) => k !== "courses");
    const f = mk(), r: any = await handle(f.sb, who(true), { action: "coupons", brandId: B1 });
    assertEquals([r.picks.courses, r.picks.media.tabelog.map((x: any) => [x.id, x.ok]), r.media.gnavi.coupons[0].now.courses, r.media.tabelog.coupons[0].now.courses], [[{ key: A, name: "梅", price: 5500, ids: { tabelog: "30", gnavi: "2" } }], [["30", true], ["31", false]], "7", "31"]);
    const u = { ...guessU({ tabelog: TBF, gnavi: GNF }), courses: [A] }, media = Object.fromEntries(["tabelog", "gnavi"].map((m) => [m, { no: "7", own: linkOwn({ ...u, courses: undefined }, m, "7", m === "gnavi" ? GNF : TBF).own }])), save = { action: "couponSave", brandId: B1, version: 0, u, media, push: true };
    { const y = mk(); await handle(y.sb, who(true), save); assertEquals(y.calls.map((x) => x[0]), ["shp_coupon_save"]); assertEquals(y.calls[0][1].p_u.courses, [A]); } // まだ許していないので、台帳だけ
    CAN.tabelog.push("courses"); CAN.gnavi.push("courses");
    { const y = mk(); await handle(y.sb, who(true), save); assertEquals(y.calls[1][1].p_items.map((x: any) => [x.changes.coupons[0].set, x.expected.coupons[0][0].set]), [[{ courses: "30,31" }, { courses: "31" }], [{ courses: "7,2" }, { courses: "7" }]]); }
    const own = (m: string, v: string) => ({ ...save, media: { [m]: { no: "7", own: { ...media[m].own, courses: v } } } });
    { const y = mk(); await handle(y.sb, who(true), own("gnavi", "2,7")); assertEquals(y.calls[1][1].p_items[0].changes.coupons[0].set, { courses: "2,7" }); }
    for (const [b, m] of [[own("gnavi", "99"), "選べないコース"], [own("gnavi", "2,2"), "選べないコース"], [own("gnavi", "x"), "形が正しく"], [{ ...save, u: { ...u, courses: ["x"] } }, "形が正しく"], [{ ...save, u: { ...u, courses: [A, A] } }, "形が正しく"]] as any[]) { const y = mk(); await assertRejects(() => handle(y.sb, who(true), b), Error, m); assertEquals(y.calls, []); }
    OPS.tabelog = ["new"]; const add = { ...save, media: { tabelog: { no: "", own: {} } }, u: { ...u, terms: ["併用不可"] } };
    { const y = mk(); await handle(y.sb, who(true), add); assertEquals(y.calls[1][1].p_changes.set.courses, "30"); }
    CAN.tabelog = CAN.tabelog.filter((k) => k !== "courses"); { const y = mk(); await handle(y.sb, who(true), add); assertEquals(y.calls[1][1].p_changes.set.courses, undefined); }
  } finally { Object.assign(CAN, keep); Object.assign(OPS, keepO); }
});

// ---- 画面と同じ決まり（shop-fields.js）----
Deno.test("媒体に入れる欄を選ぶ: 選んだ欄だけを頼む。自動で入らない欄は、選んでも入れない", () => {
  const own = { ...EMPTY_OWN, pr_title: "新しい題です", pr_body: "新しい文です" }, now = { hours: [], site_url: "https://old.example/", pr_title: "前の題です", pr_body: "前の文です", tel: "03-1111-1111" };
  assertEquals(Object.keys(pushOf("tabelog", SHOP, own, now)!.changes).sort(), ["hours", "pr_body", "pr_title", "site_url"]);
  assertEquals(pushOf("tabelog", SHOP, own, now, ["pr_body", "tel"]), { changes: { pr_body: "新しい文です" }, expected: { pr_body: ["前の文です"] } });
  assertEquals(pushOf("tabelog", SHOP, own, now, ["tel"]), null);
});
Deno.test("欄の一覧: 中身のある欄は、どの媒体も画面の並びに1回ずつある。自動で入れられない営業時間は、先に分かる", () => {
  for (const [m, x] of Object.entries(MEDIA as any) as [string, any][]) assertEquals(x.rows.filter((r: any) => r.k).map((r: any) => r.k).sort(), Object.keys(x.fields).sort(), m);
  const now = [band(WD, "16:00", "24:00", "23:00"), band(["sat"], "12:00", "24:00")];
  assertEquals(hoursStop("gnavi", now, now), ""); assertEquals(hoursStop("gnavi", [band(WD, "17:00", "24:00"), now[1]], now), "");
  assert(hoursStop("gnavi", [...now, band(["mon"], "11:00", "14:00")], now)); assertEquals(hoursStop("tabelog", [...now, band(["mon"], "11:00", "14:00")], now), "");
  assert(hoursStop("tabelog", [now[0]], now)); assertEquals(hoursDiff([band(WD, "16:00", "25:00"), now[1]], now), WD);
});

// ---- Retty のクーポン（2026-12-29）----
const RTF = { show: "表示", content: "【会計から】15%OFF", note: "", terms: "併用不可/当日OK", caution: "", until: "", type: "ネット予約時利用クーポン", seat: "利用可", courses: "11,12" };
Deno.test("Retty: 欄の変わり方・条件が長いとき・期限・コースが無いとき・来店時提示", () => {
  const u = { ...emptyU(), title: "新しいクーポン", terms: ["併用不可", "2名様から"], present: "予約時", note: "補足" }, row = (x: any = {}, own: any = {}) => ({ u: { ...u, ...x }, media: { retty: { no: "", own } } });
  const l = look(row(), "retty", undefined, undefined) as any; assertEquals([l.v, l.ng, l.warn], [{ show: "表示", content: "新しいクーポン", note: "補足", terms: "併用不可/2名様から/予約時", caution: "", until: "", type: "ネット予約時利用クーポン", seat: "利用可", courses: "" }, [], ""]);
  const long = look(row({ terms: ["あ".repeat(100)], present: "い".repeat(80) }), "retty", undefined, undefined) as any; assertEquals([long.v.terms.length, long.v.caution.length, long.ng], [100, 80, []]);
  assert((look(row({ seat: false }), "retty", undefined, undefined) as any).warn.includes("1つ以上")); const w = look(row({ seat: false }, { type: "来店時提示クーポン" }), "retty", undefined, undefined) as any; assertEquals([w.warn, w.ch.includes("seat"), w.ch.includes("courses"), w.v.seat], ["", false, false, "利用不可"]);
  assert((look(row({ renew: false, until: "2025-01-31" }), "retty", undefined, undefined) as any).warn.includes("過ぎています")); assertEquals((look(row({ renew: false, until: "2099-01-31" }), "retty", undefined, undefined) as any).v.until, "2099-01-31");
  // 結んだばかりでは変わらない。出していない間の期限は止める。ほかの所が変わるだけなら止めない
  const off = { ...RTF, show: "非表示", until: "2025-01-31" }, t = ledger({ retty: off }) as any; assertEquals([(look(t, "retty", off) as any).ch, t.u.renew, t.u.terms], [[], false, ["併用不可", "当日OK"]]);
  t.u.title = "x"; assertEquals((look(t, "retty", off) as any).warn, ""); t.u.until = "2099-01-31"; assert((look(t, "retty", off) as any).warn.includes("出していない間")); t.media.retty.own.show = "表示"; assertEquals((look(t, "retty", off) as any).warn, "");
  // 食べログ・ぐるなびと一緒のときの統一の文は、今までどおり
  assertEquals(guessU({ gnavi: GNF, retty: RTF }), guessU({ gnavi: GNF })); assertEquals(guessU({ tabelog: TBF, gnavi: GNF, retty: RTF }), guessU({ tabelog: TBF, gnavi: GNF }));
  const cs = [["1", "非表示"], ["2", "表示"], ["3", "表示"]].map(([id, show]) => ({ id, now: { show } })); assertEquals([groupIds("retty", cs, ["3", "1", "2"]), groupIds("gnavi", cs, ["3", "1", "2"])], [["3", "2", "1"], ["3", "1", "2"]]);
});
Deno.test("Retty: 閉じている間は、見えるだけで何も頼まない。開けると、直す・新しく出すを頼める", async () => {
  const keep = structuredClone(CAN), keepO = structuredClone(OPS), id = "00000000-0000-4000-8000-0000000000aa";
  const mk = (coupons: any[]) => { const f = fake(); f.sb.rpc = (n: string, a: any) => { f.calls.push([n, a]); return Promise.resolve({ data: n === "shp_coupon_save" ? { id, version: 1 } : "job", error: null }); };
    f.T.crs_media_accounts = [...f.T.crs_media_accounts, { ...f.T.crs_media_accounts.find((x: any) => x.brand_id === B1), id: "a9", media: "retty", ext_id: "9" }]; f.T.shp_coupons = []; f.T.crs_push_jobs = []; f.T.shp_scheduled = []; f.T.crs_media_current = [{ account_id: "a9", media_course_id: "11", listed: true, rname: "梅コース" }];
    f.T.shp_current = [{ brand_id: B1, media: "retty", read_at: "2026-12-29T00:00:00Z", fields: { coupons, coupon_shape: [] } }]; return f; };
  const u = { ...emptyU(), title: "新しいクーポン", terms: ["併用不可"] }, add = { action: "couponSave", brandId: B1, version: 0, u, media: { retty: { no: "", own: { courses: "11" } } }, push: true }, one = [{ id: "7", no: "", shown: true, expired: false, f: RTF, courses: [["11", "梅コース"], ["12", "竹コース"]] }];
  try {
    CAN.retty = []; OPS.retty = [];
    { const f = mk([]), r: any = await handle(f.sb, who(true), { action: "coupons", brandId: B1 }); assertEquals([r.media.retty.ready, r.media.retty.can, r.media.retty.ops, r.media.retty.coupons, r.picks.media.retty], [true, [], [], [], [{ id: "11", name: "梅コース", ok: true }]]); await assertRejects(() => handle(f.sb, who(true), add), Error, "まだ準備中です"); assertEquals(f.calls, []); }
    const fix = { ...add, u: guessU({ retty: RTF }), media: { retty: { no: "7", own: { content: "10%OFF" } } } };
    { const f = mk(one), r: any = await handle(f.sb, who(true), fix); assertEquals([r.pushed, f.calls.map((x) => x[0])], [[], ["shp_coupon_save"]]); }
    CAN.retty = COUPON.retty.fields.map((f: any) => f.k); OPS.retty = ["new", "del", "order"];
    { const f = mk([]), r: any = await handle(f.sb, who(true), add); assertEquals([r.pushed, f.calls[1][1].p_account, f.calls[1][1].p_changes.set], [["Retty"], "a9", { show: "表示", content: "新しいクーポン", note: "", terms: "併用不可", caution: "", until: "", type: "ネット予約時利用クーポン", seat: "利用可", courses: "11" }]); }
    { const f = mk(one), r: any = await handle(f.sb, who(true), fix); assertEquals([r.pushed, f.calls[1][1].p_items[0].changes, f.calls[1][1].p_items[0].expected], [["Retty"], { coupons: [{ id: "7", set: { content: "10%OFF" } }] }, { coupons: [[{ id: "7", set: { content: RTF.content } }]] }]); }
    { const f = mk([]); await assertRejects(() => handle(f.sb, who(true), { ...add, media: { retty: { no: "", own: { courses: "99" } } } }), Error, "選べないコース"); await assertRejects(() => handle(f.sb, who(true), { ...add, u: { ...u, seat: false }, media: { retty: { no: "", own: {} } } }), Error, "1つ以上"); assertEquals(f.calls, []); }
  } finally { Object.assign(CAN, keep); Object.assign(OPS, keepO); }
});

// ---- メニュー（レジを正本に、媒体と比べる）----
import { countOf as menuCount, fixOf, goneOf, keyOf, matchShop, missing, noteFor, opsOf, support, tooMany, unitOf } from "../../../menu-match.js";
import { PRICE } from "./menus.ts";
const mi = (name: string, price: any) => ({ name, price: String(price), note: "", mark: "", photo: false }), page = (kind: string, ...items: any[]) => ({ kind, name: "", updated: "", rows: [{ head: "見出し", note: "", items }] });
const rg = (n: string, p: number, q = 5, l = false, x: any = {}) => ({ n, s: "", c: "", k: l ? "lunch" : "food", q, p, v: true, d: null, note: "", ...x }), NOW = new Date().toISOString(), master = (...items: any[]) => ({ s1: { at: NOW, items } });
Deno.test("メニュー: 名前の書き方だけの違いは同じ・違う物は同じにしない", () => {
  for (const [a, b] of [["12．千葉(飯沼本家) 甲子", "千葉（飯沼本家）甲子"], ["【濃厚出汁】 だし巻き玉子", "だし巻き玉子"], ["黒霧島", "芋）黒霧島"], ["ライム・サワー", "らいむサワー"], ["もも", "もも（2本）"]]) assertEquals(keyOf(a), keyOf(b));
  assert(keyOf("ウーロン茶") !== keyOf("ウーロンハイ")); assert(keyOf("【限定】") !== ""); assertEquals([unitOf("もも（２本）"), unitOf("もも"), unitOf("〆の餅 3個")], [2, 0, 3]);
});
Deno.test("メニュー: 値段の違い・本数・似た名前・ランチ・人が決めた結び付き", () => {
  const shop = { storeId: "s1", media: { tabelog: { at: "", list: [page("food", mi("枝豆", 528), mi("もも", 198), mi("レバー", 220), mi("焼き鳥5本盛り合わせ", 1628), mi("鳥ユッケ", 1098), mi("謎の一品", 100), mi("時価の魚", ""), mi("きじ焼き丼", 649)), page("lunch", mi("きじ焼き丼", 1100))] }, retty: { at: "", list: [page("food", mi("枝豆", 499))] } } };
  const reg = [rg("枝豆", 499), rg("もも（2本）", 396), rg("レバー（2本）", 462), rg("焼き鳥五種盛り合わせ", 1628), rg("鶏ユッケ", 1078), rg("時価の魚", 2000), rg("きじ焼き丼", 1100, 99, true), rg("きじ焼き丼", 649, 5)];
  const go = (links: any[] = []) => Object.fromEntries(matchShop(shop, reg, links).map((r: any) => [r.kind + r.name, r])), a = go();
  assertEquals(Object.entries(a).map(([k, r]: any) => [k, r.state, r.apart]), [["food枝豆", "diff", true], ["foodもも", "same", false], ["foodレバー", "unit", false], ["food焼き鳥5本盛り合わせ", "same", false], ["food鳥ユッケ", "guess", false], ["food謎の一品", "none", false], ["food時価の魚", "same", false], ["foodきじ焼き丼", "same", false], ["lunchきじ焼き丼", "same", false]]);
  assertEquals(a["food鳥ユッケ"].guess.p, 1078); assertEquals(menuCount(Object.values(a)), { diff: 2, miss: 0, gone: 1, ask: 1, all: 9 });
  const k = keyOf("鳥ユッケ"); assertEquals(go([{ store_id: "s1", name_key: k, pos_name: "鶏ユッケ" }])["food鳥ユッケ"].state, "diff"); assertEquals(go([{ store_id: "s1", name_key: k, pos_name: null }])["food鳥ユッケ"].state, "none"); assertEquals(go([{ store_id: "s1", name_key: k, pos_name: null, keep: true }])["food鳥ユッケ"].state, "keep");
  // ほかの店で決めた結び付きは使う。ほかの店の「レジに無い」と、この店のレジに無い商品は使わない。この店で決めた物が先
  assertEquals(go([{ store_id: "s2", name_key: k, pos_name: "鶏ユッケ" }])["food鳥ユッケ"].state, "diff"); assertEquals(go([{ store_id: "s2", name_key: k, pos_name: null }, { store_id: "s3", name_key: k, pos_name: "別の物" }])["food鳥ユッケ"].state, "guess");
  assertEquals(go([{ store_id: "s2", name_key: k, pos_name: "鶏ユッケ" }, { store_id: "s1", name_key: k, pos_name: null }])["food鳥ユッケ"].state, "none");
});
Deno.test("メニュー: 同じ名前の品が2つあるとき、片方がレジと合えば、もう片方は違うと言わない", () => {
  const go = (...ps: number[]) => (matchShop({ storeId: "s1", media: { tabelog: { at: "", list: [page("food", ...ps.map((p) => mi("王道の白", p)))] } } }, [rg("王道の白（味噌）", 1408)], []) as any[]).map((r) => [r.state, !!r.twin]);
  assertEquals(go(1408, 1298), [["same", false], ["none", true]]); assertEquals(go(1300, 1298), [["diff", false], ["diff", false]]); assertEquals(go(1298), [["diff", false]]);
});
Deno.test("メニュー: 見出しと合わせた名前が、レジの名前と同じなら、同じ物", () => {
  const g = (head: string, ...items: any[]) => ({ head, note: "", items }), shop = { storeId: "s1", media: { tabelog: { at: "", list: [{ kind: "food", name: "", updated: "", rows: [g("もつ鍋", mi("王道の白", 1408), mi("コクの黒", 1408)), g("鶏むしゃ鍋", mi("王道の白", 1298), mi("コクの黒", 1408))] }] } } };
  const reg = [rg("王道の白（味噌）", 1408), rg("コクの黒", 1408), rg("鶏むしゃ鍋　王道の白", 1398), rg("鶏むしゃ鍋　コクの黒", 1408)], rows = matchShop(shop, reg, []) as any[];
  assertEquals(rows.map((r) => [r.name, r.prices.tabelog, r.state, r.pos?.p]), [["王道の白", 1408, "same", 1408], ["コクの黒", 1408, "same", 1408], ["王道の白", 1298, "diff", 1398]]); assertEquals(missing(shop, reg, rows, []), []);
});
Deno.test("メニュー: 媒体どうしは、同じ名前なら値段の同じ物を先に合わせる", () => {
  const rs = matchShop({ storeId: "s1", media: { tabelog: { at: "", list: [page("food", mi("王道", 1408), mi("王道", 1298))] }, retty: { at: "", list: [page("food", mi("王道", 1298), mi("王道", 1408))] } } }, [rg("王道", 1408)], []) as any[];
  assertEquals(rs.map((r) => [r.id, r.prices.tabelog, r.prices.retty, r.state]), [["food|おうどう", 1408, 1408, "same"], ["food|おうどう|2", 1298, 1298, "none"]].map((x, i) => [rs[i].id, ...x.slice(1)])); assertEquals(new Set(rs.map((r) => r.id)).size, 2);
});
Deno.test("メニュー: 直せる品と、先に人が見る品", () => {
  const f = (m: any[], r: any[]) => (matchShop({ storeId: "s1", media: { tabelog: { at: "", list: [page("food", ...m)] } } }, r, []) as any[]).map((x) => { const y = fixOf(x); return y ? [y.to, y.check.slice(0, 6)] : null; });
  assertEquals(f([mi("枝豆", 429)], [rg("枝豆", 528)]), [[528, ""]]); assertEquals(f([mi("枝豆", 528)], [rg("枝豆", 528)]), [null]); assertEquals(f([mi("枝豆", "")], [rg("枝豆", 528)]), [null]);
  assertEquals(f([mi("酎ハイ", 319)], [rg("酎ハイ", 539)]), [[539, "値段の差が大"]]);
  assertEquals(f([mi("レバー", 220)], [rg("レバー（2本）", 462)]), [null]); assertEquals(f([mi("王道", 1300), mi("王道", 1298)], [rg("王道", 1408)]), [[1408, "同じ名前の品"], [1408, "同じ名前の品"]]);
});
Deno.test("メニュー: 載っていない品・レジに無い品・補助の商品", () => {
  const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10), P = (kind: string, name: string, head: string, ...items: any[]) => ({ kind, name, updated: "", rows: [{ head, note: "", items }] });
  const shop = { storeId: "s1", media: { tabelog: { at: "", list: [P("food", "料理", "酒肴", mi("枝豆", 499), mi("昔の品", 300), mi("レバ煮ラ", 1078)), P("drink", "飲み物", "サワー", mi("男梅サワー", 649))] }, retty: { at: "", list: [P("food", "", "一品", mi("枝豆", 499), mi("冷奴", 300))] } } };
  const reg = [rg("枝豆", 499, 5, false, { c: "クイック" }), rg("冷奴", 300, 5, false, { c: "クイック" }), rg("レバ煮ラ", 1078, 0, false, { v: false, d: day(45) }), rg("男梅サワー", 649, 5, false, { k: "drink", c: "サワー" }), rg("巨峰サワー", 649, 5, false, { k: "drink", c: "サワー" }), rg("日替り定食", 1200, 9, true, { v: false, d: day(2), c: "ランチメニュー" }), rg("季節の品", 900, 0, false, { v: false }),
    rg("新しい鍋", 1639, 0, false, { c: "鍋" }), rg("ニラ", 429, 5, false, { c: "鍋トッピング" }), rg("お通し", 484), rg("追加スープ", 330), rg("温泉卵", 50)];
  const rows = matchShop(shop, reg, []) as any[], m = missing(shop, reg, rows, []) as any[], by = Object.fromEntries(m.map((x) => [x.name, x.media]));
  assertEquals(by, { "冷奴": { tabelog: { menu: "料理", head: "酒肴" } }, "巨峰サワー": { tabelog: { menu: "飲み物", head: "サワー" }, retty: null }, "男梅サワー": { retty: null }, "日替り定食": { tabelog: null, retty: null }, "新しい鍋": { tabelog: null, retty: null } });
  assertEquals(rows.filter(goneOf).map((r) => [r.name, r.state]), [["昔の品", "none"], ["レバ煮ラ", "hid"]]); assertEquals(missing(shop, reg, rows, [{ store_id: "s1", pos_key: m[0].key }]).length, m.length - 1); assertEquals(missing(shop, reg, rows, [{ store_id: "s2", pos_key: m[0].key }]).length, m.length);
  for (const [n, c, y] of [["ニラ", "鍋トッピング", true], ["おちょこ", "日本酒", true], ["テイクアウト　日替わり", "ランチ", true], ["シャンディガフ", "ビール", false], ["焼きおにぎり", "ご飯もの", false], ["サービス料", "割増料金", true], ["ハイボール　ハッピーアワー", "ウイスキー", true]] as any[]) assertEquals(support(rg(n, 500, 1, false, { c })), y, n);
  assert(support(rg("焼き餅（2ヶ）", 418, 1, false, { note: "注文したお客様用の、追加メニューです" }))); assertEquals(keyOf("枝豆"), keyOf("えだまめ"));
  assertEquals(noteFor("あ。" + "い".repeat(198) + "。う", "retty"), "あ。"); assertEquals(noteFor("あ".repeat(300), "retty"), ""); assertEquals(noteFor(" a\r\nb ", "tabelog"), "a\nb");
});
Deno.test("メニュー: 媒体に入れる頼み（値段・消す・足すを一度に。社長・本部だけ・開いている媒体だけ・見ていた物と違えば断る）", async () => {
  const list = [{ kind: "food", name: "基本", updated: "", rows: [{ head: "前菜", note: "", items: [mi("枝豆", 429), mi("枝豆", 429), mi("キムチ", 300), mi("昔の品", 100), mi("謎", 200)] }] }], items0 = [rg("枝豆", 528), rg("キムチ", 330), rg("唐揚げ", 858, 5, false, { note: "店の一番人気。" })];
  const mk = (busy = false, at = NOW) => { const f = fake(); f.T.shp_current = [{ brand_id: B1, media: "tabelog", menus: { at: "x", list } }]; f.T.mnu_links = []; f.T.mnu_off = []; f.T.crs_push_jobs = [];
    f.sb.rpc = (n: string, a: any) => { f.calls.push([n, a]); return Promise.resolve({ data: n === "mnu_master" ? { s1: { at, items: items0 } } : busy ? null : "j1", error: null }); }; return f; };
  const rows = matchShop({ storeId: "s1", media: { tabelog: { at: "", list } } }, items0, []) as any[], id = (n: string) => rows.find((r) => r.name === n).id, key = keyOf("唐揚げ"), price = [{ id: id("枝豆"), to: 528, from: { tabelog: 429 } }], gone = [{ id: id("昔の品") }], add = [{ key, to: 858, name: "鶏の唐揚げ", spot: { tabelog: { menu: "基本", head: "前菜" } } }];
  const ask = (x: any = {}) => ({ action: "menuPush", brandId: B1, media: ["tabelog"], price, ...x }), was = [...PRICE], no = (x: any, msg: string, f = mk()) => assertRejects(() => handle(f.sb, who(true), ask(x)), Error, msg), sent = async (x: any) => { const f = mk(), r: any = await handle(f.sb, who(true), ask(x)), p = f.calls.filter((y) => y[0] === "shp_menu_push"); assertEquals([r.pushed, p.length], [["食べログ"], 1]); return p[0][1].p_items; };
  try {
    PRICE.splice(0, 9); await no({}, "準備中"); PRICE.push("tabelog");
    await assertRejects(() => handle(mk().sb, who(false), ask()), Error, "社長・本部だけ"); await no({ brandId: B2 }, "操作できません"); await no({ media: ["gnavi"] }, "準備中");
    for (const p of [[{ id: id("枝豆"), to: 500, from: { tabelog: 429 } }], [{ id: id("枝豆"), to: 528, from: { tabelog: 400 } }], [{ id: "無い", to: 528, from: {} }]]) await no({ price: p }, "内容が変わりました");
    await no({ price: [] }, "選んで"); await no({}, "途中", mk(true)); await no({ gone: [{ id: id("枝豆") }] }, "内容が変わりました"); await no({ add: [{ ...add[0], to: 1 }] }, "内容が変わりました"); await no({ add: [{ ...add[0], key: keyOf("枝豆") }] }, "内容が変わりました");
    await no({ add: [{ ...add[0], name: " " }] }, "名前"); await no({ add: [{ ...add[0], name: "あ".repeat(51) }] }, "50字まで"); await no({ add: [{ ...add[0], spot: {} }] }, "見出しを選んで"); await no({ add: [{ ...add[0], spot: { tabelog: { head: "", isNew: true } } }] }, "見出しは");
    await no({ add }, "3日以上", mk(false, "2026-01-01T00:00:00Z")); await no({ gone }, "3日以上", mk(false, "2026-01-01T00:00:00Z")); await handle(mk(false, "2026-01-01T00:00:00Z").sb, who(true), ask()); // 値段だけは直せる
    assertEquals(await sent({}), [{ kind: "food", menu: "基本", head: "前菜", name: "枝豆", from: "429", to: "528" }]);
    assertEquals(await sent({ gone, add }), [{ kind: "food", menu: "基本", head: "前菜", name: "枝豆", from: "429", to: "528" }, { op: "del", kind: "food", menu: "基本", head: "前菜", name: "昔の品", from: "100" }, { op: "add", kind: "food", menu: "基本", head: "前菜", name: "鶏の唐揚げ", to: "858", note: "店の一番人気。" }]);
    assertEquals((await sent({ price: [], add: [{ ...add[0], spot: { tabelog: { head: "揚げ物", isNew: true } } }] }))[0].newHead, true); assertEquals((await sent({ price: [], add: [{ ...add[0], spot: { tabelog: { head: "前菜", isNew: true } } }] }))[0].newHead, undefined); // もうある見出しなら、そこに足す
    const ops = [1, 2, 3].map((i) => ({ op: "del", kind: "food", menu: "基本", head: "前菜", name: ["枝豆", "キムチ", "謎"][i - 1], from: ["429", "300", "200"][i - 1] })); assertEquals([tooMany(ops, { list }), tooMany(ops.slice(1), { list })], ["料理", null]);
    assertEquals(opsOf({ add: [{ m: { media: { retty: null }, kind: "food", to: 1 }, name: "x", spot: { tabelog: { menu: "", head: "" } } }] }, "tabelog"), []); // もう載っている媒体には足さない
  } finally { PRICE.splice(0, 9, ...was); }
});
Deno.test("メニュー: 見えるのは自分のお店だけ・決められるのは本部と社長だけ・レジに無い商品は断る", async () => {
  const mk = () => { const f = fake(); f.T.shp_current = [{ brand_id: B1, media: "tabelog", menus: { at: "x", list: [] } }, { brand_id: B2, media: "tabelog", menus: { at: "x", list: [] } }]; f.T.mnu_links = [{ store_id: "s1", name_key: "a", pos_name: "枝豆" }, { store_id: "s2", name_key: "b", pos_name: "c" }]; f.T.mnu_off = [{ store_id: "s1", pos_key: "x" }, { store_id: "s2", pos_key: "y" }];
    const from = f.sb.from; f.sb.from = (t: string) => { const q = from(t); q.upsert = (v: any, o: any) => { f.calls.push(["upsert", t, v, o]); return Promise.resolve({ data: null, error: null }); }; q.delete = () => { f.calls.push(["delete", t]); return q; }; return q; };
    f.sb.rpc = (n: string, a: any) => { f.calls.push([n, a]); return Promise.resolve({ data: master(rg("枝豆", 499)), error: null }); }; return f; };
  const f = mk(), r: any = await handle(f.sb, who(false), { action: "menus" });
  assertEquals([r.canEdit, r.shops.map((x: any) => [x.brandId, x.name, Object.keys(x.media)]), r.links], [false, [[B1, "見本の店", ["tabelog"]]], [{ store_id: "s1", name_key: "a", pos_name: "枝豆" }]]); assertEquals(f.calls, [["mnu_master", { p_stores: ["s1"] }]]);
  await assertRejects(() => handle(mk().sb, who(false), { action: "menuLink", brandId: B1, key: "a", pos: "枝豆" }), Error, "社長・本部だけ"); await assertRejects(() => handle(mk().sb, who(true), { action: "menuLink", brandId: B2, key: "a", pos: null }), Error, "操作できません");
  await assertRejects(() => handle(mk().sb, who(true), { action: "menuLink", brandId: B1, key: "a", pos: "無い物" }), Error, "レジにありません"); await assertRejects(() => handle(mk().sb, who(true), { action: "menuLink", brandId: B1, key: "", pos: null }), Error, "名前"); await assertRejects(() => handle(mk().sb, who(true), { action: "menuLink", brandId: B1, key: "a" }), Error, "選んで");
  const g = mk(); await handle(g.sb, who(true), { action: "menuLink", brandId: B1, key: "a", pos: "枝豆" }); const u = g.calls.find((x) => x[0] === "upsert"); assertEquals([u[1], u[2].store_id, u[2].name_key, u[2].pos_name, u[2].updated_by], ["mnu_links", "s1", "a", "枝豆", "u1"]);
  const h = mk(); await handle(h.sb, who(true), { action: "menuLink", brandId: B1, key: "a", undo: true }); assert(h.calls.some((x) => x[0] === "delete") && !h.calls.some((x) => x[0] === "upsert")); assertEquals([r.offs, r.regAt.s1, r.register.s1.length], [[{ store_id: "s1", pos_key: "x" }], NOW, 1]);
  const o = mk(); await handle(o.sb, who(true), { action: "menuLink", brandId: B1, off: "唐揚げ" }); const ou = o.calls.find((x) => x[0] === "upsert"); assertEquals([ou[1], ou[2].pos_key, "pos_name" in ou[2], ou[3].onConflict], ["mnu_off", "唐揚げ", false, "store_id,pos_key"]); await assertRejects(() => handle(mk().sb, who(false), { action: "menuLink", brandId: B1, off: "a" }), Error, "社長・本部だけ");
  const kp = mk(); await handle(kp.sb, who(true), { action: "menuLink", brandId: B1, key: "a", pos: null, keep: true }); const ku = kp.calls.find((x) => x[0] === "upsert"); assertEquals([ku[1], ku[2].pos_name, ku[2].keep], ["mnu_links", null, true]);
  // 店舗情報の画面には、メニューを送らない（重くしない）
  const w = fake(); w.T.shp_current = [{ brand_id: B1, media: "tabelog", fields: { name: "x", menus: { at: "x" } }, read_at: "2026-12-30T00:00:00Z" }]; assertEquals(((await handle(w.sb, who(true), { action: "get", brandId: B1 })) as any).media.find((m: any) => m.media === "tabelog").raw, { name: "x" });
});

import { changedOf, newMenu, todoOf } from "../../../menu-match.js";
import { applyMenu, diffOf, kindOf, toList } from "../../../google-menu.js";
import { googlePush, googleShops } from "./google.ts";

Deno.test("メニュー: レジで変わった商品と、まとめて直してよい品", () => {
  const at = (n: number) => `2026-12-${20 + n}T00:20:00Z`, P = (i: string, n: string, p: number, x = {}) => ({ i, n, s: "", p, c: "前菜", k: "food", v: true, q: 1, d: null, note: "", ...x });
  const reg = [P("1", "枝豆", 583), P("2", "鍋", 3000), P("3", "新顔", 500), P("4", "もどり", 400), P("5", "やめた", 300, { v: false }), P("6", "同じになった", 700), P("8", "鶏ユッケ", 1078), P("9", "大台", 2000), P("11", "載せていない", 900)];
  const it = (name: string, price: number) => ({ name, price: String(price), note: "", mark: "", photo: false }), shop = { storeId: "s1", media: { tabelog: { at: "", list: [{ kind: "food", name: "基本", updated: "", rows: [{ head: "前菜", note: "", items: [it("枝豆", 528), it("鍋", 1200), it("やめた", 300), it("昔の品", 100), it("同じになった", 700), it("鳥ユッケ", 1098), it("大台", 1300)] }] }] } } };
  const c = (item_id: string, what: string, name: string, was: number | null, now: number | null, n = 1, store_id = "s1") => ({ store_id, item_id, what, name, kind: "food", was, now, found_at: at(n) });
  const chg = [c("1", "price", "枝豆", 528, 550), c("1", "price", "枝豆", 550, 583, 2), c("2", "price", "鍋", 2800, 3000), c("3", "new", "新顔", null, 500, 3), c("4", "price", "もどり", 400, 450), c("4", "price", "もどり", 450, 400, 2), c("5", "stop", "やめた", 300, null), c("6", "price", "同じになった", 650, 700), c("11", "price", "載せていない", 1, 900), c("7", "stop", "昔の品", 100, null), c("8", "price", "鶏ユッケ", 1098, 1078), c("9", "price", "大台", 1300, 2000), c("9", "price", "よその店", 1, 2, 1, "s2"), c("10", "new", "一日だけ", null, 1), c("10", "stop", "一日だけ", 1, null, 2)];
  const rows = matchShop(shop, reg, []) as any[], miss = missing(shop, reg, rows, []) as any[], got = changedOf(shop, chg, rows, miss) as any[], by = Object.fromEntries(got.map((x) => [x.name, x]));
  assertEquals(got[0].name, "新顔"); assertEquals(Object.keys(by).sort(), ["やめた", "同じになった", "載せていない", "大台", "新顔", "昔の品", "枝豆", "鍋", "鶏ユッケ"].sort());
  assertEquals([by["枝豆"].was, by["枝豆"].now, by["枝豆"].sure.length], [528, 583, 1]); assertEquals([by["鍋"].rows.length, by["鍋"].sure.length], [1, 0]); assertEquals(by["大台"].sure.length, 1); // 差が大きくても、媒体が前の値段なら同じ物
  assertEquals([by["新顔"].what, by["新顔"].miss.to], ["new", 500]); assertEquals([by["やめた"].rows.length, by["やめた"].sure.length, by["昔の品"].rows.length], [1, 0, 1]); assertEquals([by["鶏ユッケ"].ask.length, by["鶏ユッケ"].rows.length], [1, 0]); assertEquals([todoOf(by["同じになった"]), todoOf(by["載せていない"])], [false, false]); assertEquals(got.filter(todoOf).length, 7);
});

const L = (displayName: string, description = "", languageCode = "ja") => ({ displayName, ...(description ? { description } : {}), languageCode }), GI = (n: string, p: number, x: any = {}) => ({ labels: [L(n, x.note), ...(x.en ? [L(x.en, "", "en")] : [])], attributes: { price: { currencyCode: "JPY", units: String(p) }, ...(x.photo ? { mediaKeys: [x.photo] } : {}), ...(x.allergen ? { allergen: x.allergen } : {}) } });
const FOOD = () => ({ name: "accounts/1/locations/2/foodMenus", menus: [{ labels: [L("メニュー")], cuisines: ["JAPANESE"], sections: [{ labels: [L("前菜")], items: [GI("枝豆", 429, { en: "Edamame", photo: "k1", allergen: ["SOY"] }), GI("昔の品", 100)] }, { labels: [L("サワー")], items: [GI("レモンサワー", 495, { note: "さっぱり" })] }] }] });
Deno.test("Google のメニュー: 読む・直す（写真やほかの言葉は、そのまま残す）", () => {
  assertEquals(toList(FOOD()).map((p: any) => [p.kind, p.name, p.rows.map((g: any) => [g.head, ...g.items.map((i: any) => i.name + i.price + i.photo)])]), [["food", "メニュー", [["前菜", "枝豆429true", "昔の品100false"]]], ["drink", "メニュー", [["サワー", "レモンサワー495false"]]]]);
  assertEquals([kindOf("ランチメニュー", "丼"), kindOf("料理", "日本酒に合う"), kindOf("", "日本酒"), kindOf("", "酒の肴"), kindOf("", "お茶漬け")], ["lunch", "food", "drink", "food", "food"]); assertEquals([toList({}), (toList({ menus: [{ labels: [L("x")], sections: [{ labels: [L("a")], items: [{ labels: [L("b")], attributes: { price: { currencyCode: "USD", units: "5" } } }] }] }] } as any) as any)[0].rows[0].items[0].price], [[], ""]);
  const was = FOOD(), set = { kind: "food", menu: "メニュー", head: "前菜", name: "枝豆", from: "429", to: "528" }, r = applyMenu(was, [set, { op: "del", kind: "drink", menu: "メニュー", head: "サワー", name: "レモンサワー", from: "495" }, { op: "add", kind: "food", menu: "メニュー", head: "前菜", name: "冷奴", to: "330", note: "ひやひや" }, { op: "add", kind: "drink", menu: "飲み物", head: "ビール", name: "生ビール", to: "638", note: "", newHead: true }, { op: "add", kind: "drink", menu: "飲み物", head: "ビール", name: "黒ビール", to: "638", note: "", newHead: true }]);
  assertEquals(r.moved, []); assertEquals(was, FOOD()); assertEquals(r.menus[0].cuisines, ["JAPANESE"]);
  assertEquals(r.menus[0].sections.map((s: any) => s.labels[0].displayName), ["前菜"]); // 品の無くなった見出しは送らない
  assertEquals(r.menus[0].sections[0].items[0], { labels: [L("枝豆"), L("Edamame", "", "en")], attributes: { price: { currencyCode: "JPY", units: "528" }, mediaKeys: ["k1"], allergen: ["SOY"] } });
  assertEquals(r.menus[0].sections[0].items[2], { labels: [L("冷奴", "ひやひや")], attributes: { price: { currencyCode: "JPY", units: "330" } } }); assertEquals(r.menus[1].sections.length, 1); assertEquals(r.menus[1].sections[0].items.length, 2);
  assertEquals(applyMenu(FOOD(), [{ ...set, from: "400" }]).moved, ["枝豆"]); assertEquals(applyMenu(FOOD(), [{ op: "add", kind: "food", menu: "メニュー", head: "無い", name: "x", to: "1" }]).moved, ["無い"]); assertEquals(applyMenu(FOOD(), [{ op: "add", kind: "food", menu: "メニュー", head: "前菜", name: "枝豆", to: "1" }]).moved, ["枝豆"]);
  assertEquals(diffOf({ menus: r.menus }, { menus: r.menus }), []); assertEquals(diffOf({ menus: r.menus }, FOOD()).sort(), ["枝豆", "冷奴", "生ビール", "黒ビール", "レモンサワー"].sort());
});
Deno.test("Google のメニュー: 送る前に読み直し、前の内容を残し、送ったあとに確かめる", async () => {
  const run = async (food: any, ops: any[], lie = false) => { let now = food; const log: any[] = [], f = fake(); f.T.shp_current = []; f.T.gbp_audit = []; const sb = { ...f.sb, from: (t: string) => ({ insert: (v: any) => { log.push([t, v]); return Promise.resolve({ data: null, error: null }); }, upsert: (v: any) => { log.push([t, v]); return Promise.resolve({ data: null, error: null }); } }) } as any;
    const g = { call: (_: string, url: string, init: any = {}) => { log.push([init.method ?? "GET", url]); if (init.method) { log[log.length - 1].push(init.body); if (!lie) now = init.body; } return Promise.resolve(structuredClone(now)); } };
    let left: any, err: any; try { left = await googlePush(sb, "u1", B1, { id: "l1", connection_id: "c", account_name: "accounts/1", location_name: "locations/2" }, ops, g); } catch (e) { err = e; } return { log, left, err }; };
  const set = { kind: "food", menu: "メニュー", head: "前菜", name: "枝豆", from: "429", to: "528" }, a = await run(FOOD(), [set]); assertEquals(a.log.map((x) => x[0]), ["GET", "gbp_audit", "PATCH", "GET", "shp_current"]); assertEquals(a.left, []); assertEquals(a.log[1][1].detail.before, FOOD().menus); assert(a.log[2][1].endsWith("/accounts/1/locations/2/foodMenus?updateMask=menus")); assertEquals(a.log[2][2].name, "accounts/1/locations/2/foodMenus"); assertEquals([a.log[4][1].media, a.log[4][1].fields.menus.list[0].rows[0].items[0].price], ["google", "528"]);
  const b = await run(FOOD(), [{ ...set, from: "1" }]); assertEquals([b.err.status, b.log.some((x) => x[0] === "PATCH")], [409, false]); assertEquals((await run(FOOD(), [set], true)).left, ["枝豆"]);
  const e = await run({}, [{ op: "add", kind: "food", menu: "料理", head: "前菜", name: "枝豆", to: "528", note: "", newHead: true }]); assertEquals([e.left, e.log[2][2].menus.length], [[], 1]); // 空のところへの登録
  const f = fake(); f.T.gbp_locations = [{ id: "a", brand_id: B1, enabled: true, can_food_menu: true }, { id: "b", brand_id: B2, enabled: true, can_food_menu: true }, { id: "c", brand_id: B2, enabled: true, can_food_menu: true }, { id: "d", brand_id: B1, enabled: false, can_food_menu: true }]; assertEquals([...(await googleShops(f.sb, [B1, B2])).keys()], [B1]);
});

Deno.test("メニュー: 名前の無いメニュー（Retty）にも足せる。Google は空でも見出しを作れる", async () => {
  const f = fake(), list = [{ kind: "food", name: "", updated: "", rows: [{ head: "前菜", note: "", items: [{ name: "冷奴", price: "300", note: "", mark: "", photo: false }] }] }], was = [...PRICE];
  assertEquals([newMenu({ list }, "retty", "food"), newMenu({ list }, "retty", "drink"), newMenu({ list: [] }, "google", "drink")], ["", null, "飲み物"]);
  f.T.shp_current = [{ brand_id: B1, media: "retty", menus: { at: "x", list } }]; f.T.mnu_links = []; f.T.mnu_off = []; f.T.mnu_pos_changes = []; f.T.gbp_locations = []; f.T.crs_push_jobs = []; f.T.crs_media_accounts = [{ id: "r1", brand_id: B1, media: "retty", is_active: true }];
  const rpc = f.sb.rpc; f.sb.rpc = (n: string, a: any) => n === "mnu_master" ? Promise.resolve({ data: { s1: { at: new Date().toISOString(), items: [{ i: "1", n: "唐揚げ", s: "", c: "前菜", k: "food", p: 858, v: true, q: 1, d: null, note: "" }] } }, error: null }) : rpc(n, a);
  try {
    PRICE.splice(0, 9, "retty"); const add = (spot: any) => handle(f.sb, who(true), { action: "menuPush", brandId: B1, media: ["retty"], add: [{ key: keyOf("唐揚げ"), to: 858, name: "唐揚げ", spot: { retty: spot } }] });
    await add({ menu: "", head: "前菜" }); await add({ menu: "", head: "揚げ物", isNew: true });
    assertEquals(f.calls.filter((x) => x[0] === "shp_menu_push").map((x) => x[1].p_items), [[{ op: "add", kind: "food", menu: "", head: "前菜", name: "唐揚げ", to: "858", note: "" }], [{ op: "add", kind: "food", menu: "", head: "揚げ物", name: "唐揚げ", to: "858", note: "", newHead: true }]]);
  } finally { PRICE.splice(0, 9, ...was); }
});

Deno.test("メニュー: レジの読み直しを頼む。もう頼んであれば、そのまま。見るだけの人はできない", async () => {
  const mk = (code: string | null, rows: any[] = []) => { const f = fake(), from = f.sb.from, put: any[] = []; f.T.shp_current = []; f.T.mnu_links = []; f.T.mnu_off = []; f.T.import_run_requests = rows; f.sb.from = (t: string) => { const q = from(t); if (t === "import_run_requests") q.insert = (v: any) => { put.push(v); return Promise.resolve({ error: code ? { code } : null }); }; return q; };
    f.sb.rpc = () => Promise.resolve({ data: {}, error: null }); return { f, put }; }, go = (m: any, admin = true) => handle(m.f.sb, who(admin), { action: "menuRegister" }) as any;
  const a = mk(null); await go(a); assertEquals(a.put, [{ job: "dinii-menu", requested_by: "u1" }]); await go(mk("23505")); await assertRejects(() => go(mk("500")), Error, "頼めませんでした"); const n = mk(null); await assertRejects(() => go(n, false), Error, "社長・本部だけ"); assertEquals(n.put, []);
  const st = async (status: string, min: number) => (await go(mk(null, [{ job: "dinii-menu", status, requested_at: new Date(Date.now() - min * 6e4).toISOString() }]))).regJob?.state ?? null;
  assertEquals([await st("pending", 1), await st("running", 5), await st("running", 40), await st("failed", 5), await st("success", 5)], ["working", "working", "failed", "failed", null]);
});
