// deno test --allow-env supabase/functions/course-api/course_test.ts （DBは偽物。通信しない）
// deno-lint-ignore-file no-explicit-any
import { callerOf, GbpError } from "../_shared/gbp.ts";
import { SHOW, photoHash, handle, HOLD, holdOf } from "./core.ts";
import { follow, followOver, carryOver, pricePairs, autoOn, notCourse, outsideView, linkPlan, mediaUse, MEDIA_OPS, cardOf, loginBoard, checkCrop, cropNote, initialCrop, outSize, PHOTO, photosFor, allWarnings, blockers, countChars, courseContent, courseTitle, drinkSections, gnaviDrinkKind, gnaviValues, listView, mediaOverrides, parseGnavi, parseTabelog, phaseOf, preview, sameText, stateOf, tabelogOverrides, taxOut, todosOf, warnings } from "./formats.ts";

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
const rejects = async (f: () => Promise<unknown>, status: number) => {
  try { await f(); } catch (e) { if (e instanceof GbpError && e.status === status) return; throw e; }
  throw new Error("断られるはずが通った");
};
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ADMIN, TENCHO, S1, S2, B1, B2, CORP, DRINK] = [1, 2, 3, 4, 5, 6, 7, 8].map(U);
Deno.env.set("SUPABASE_URL", "https://example.supabase.co");

// ---- 偽物のDB（使う操作だけ）----
function fakeDb(tables: Record<string, any[]>) {
  const from = (name: string) => {
    const rows = tables[name] ??= [];
    const filters: ((r: any) => boolean)[] = [];
    let op = "select", val: any, one = false, max = Infinity, sort: [string, boolean] | null = null;
    const run = () => {
      let hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "insert") { hit = [val].flat().map((v) => ({ id: crypto.randomUUID(), ...v })); rows.push(...hit); }
      if (op === "update") hit.forEach((r) => Object.assign(r, val));
      if (op === "delete") hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
      if (sort) { const [k, asc] = sort; hit = (asc ? hit : [...hit].reverse()).sort((a, b) => String(a[k] ?? "").localeCompare(String(b[k] ?? "")) * (asc ? 1 : -1)); }
      const data = structuredClone(hit.slice(0, max));
      return { data: one ? data[0] ?? null : data, error: null };
    };
    const q: any = {
      select: () => q, or: () => q, limit: (n: number) => (max = n, q),
      order: (k: string, o?: any) => (k === "created_at" && o?.ascending === false ? sort = [k, false] : null, q),
      insert: (v: any) => (op = "insert", val = v, q), update: (v: any) => (op = "update", val = v, q), delete: () => (op = "delete", q),
      eq: (k: string, v: any) => (filters.push((r) => r[k] === v), q), is: (k: string, v: any) => (filters.push((r) => (r[k] ?? null) === v), q), in: (k: string, v: any[]) => (filters.push((r) => v.includes(r[k])), q),
      gte: (k: string, v: string) => (filters.push((r) => r[k] >= v), q),
      lte: (k: string, v: string) => (filters.push((r) => r[k] <= v), q), maybeSingle: () => (one = true, q), single: () => (one = true, q),
      then: (ok: any, ng: any) => Promise.resolve().then(run).then(ok, ng),
    };
    return q;
  };
  // DB の関数の代わり（期間の重なりと version だけ。本物は SQL）
  const span = (k: any) => [k.apply_from ?? "0000", k.apply_to ?? "9999"];
  const overlaps = () => (tables.crs_courses ?? []).some((a) => tables.crs_courses.some((b) => a !== b && a.family_id === b.family_id && a.status === "active" && b.status === "active" && span(a)[0] <= span(b)[1] && span(b)[0] <= span(a)[1]));
  const dayBefore = (d: string) => new Date(Date.parse(d) - 864e5).toISOString().slice(0, 10);
  const rpc = (name: string, args: any) => {
    const done = (data: any) => Promise.resolve({ data, error: null });
    // 本物は社内情報管理（info.credentials）。ここでは info_ にだけ ID・パスワードを置く
    const fail = (message: string) => Promise.resolve({ data: null, error: { message } });
    const info = tables.info_ ??= [], hint = (k: any) => k.login.slice(0, 2) + "…";
    if (name === "crs_info_list") return done({ canView: true, canEdit: true, items: info.map((k) => ({ id: k.id, media: k.media, service: k.service ?? k.media, corporationId: k.corp, storeIds: k.stores, storeNames: "", idHint: hint(k), ready: !!k.password })) });
    if (name === "crs_info_tie") { const k = info.find((k) => k.id === args.p_cred); k.stores = [args.p_store]; if (args.p_brand) k.service = `${k.service ?? k.media}（${args.p_brand}）`; return done(null); }
    if (name === "crs_info_put") {
      let k = info.find((k) => k.id === args.p_cred);
      if (!k && info.some((k) => k.media === args.p_media && k.login === args.p_login)) return fail("この ID は、もう社内情報管理にあります");
      if (!k) info.push(k = { id: crypto.randomUUID(), corp: CORP, media: args.p_media, service: args.p_media + args.p_brand, login: "", password: "", stores: [args.p_store] });
      if (args.p_login) k.login = args.p_login;
      if (args.p_password) k.password = args.p_password;
      return done(k.id);
    }
    if (name === "crs_login_link" || name === "crs_login_put") {
      const rows = tables.crs_media_logins ??= [], put = name === "crs_login_put", old = rows.find((r) => put ? r.id === args.p_id : r.info_credential_id === args.p_cred);
      if (put && old) {
        const k = info.find((k) => k.id === old.info_credential_id);
        if (k && args.p_login) k.login = args.p_login;
        if (k && args.p_password) k.password = args.p_password;
        Object.assign(old, { label: args.p_label, login_type: args.p_login_type, ...(args.p_password ? { status: "new" } : {}) });
      }
      if (old) return done(old.id);
      let k = info.find((k) => put ? k.media === args.p_media && k.login === args.p_login : k.id === args.p_cred);
      if (put && k) return fail("P0001: この ID は、もう社内情報管理にあります");
      if (put) info.push(k = { id: crypto.randomUUID(), corp: args.p_corp, media: args.p_media, login: args.p_login, password: args.p_password, stores: args.p_stores });
      const id = crypto.randomUUID();
      rows.push({ id, corporation_id: k.corp, media: k.media, label: args.p_label ?? "", login_type: args.p_login_type ?? "merchant", source: "info", info_credential_id: k.id, id_hint: hint(k), status: "new", is_active: true });
      return done(id);
    }
    if (name === "crs_login_delete") {
      if (tables.crs_media_accounts?.some((a) => a.login_id === args.p_id && a.is_active)) return done("used");
      tables.crs_media_logins.splice(tables.crs_media_logins.findIndex((r) => r.id === args.p_id), 1);
      return done("ok");
    }
    if (name === "crs_terms_add") {
      const { start, items } = args.p, backup = structuredClone(tables.crs_courses), ids: string[] = [];
      const undo = (error: string) => { tables.crs_courses.splice(0, Infinity, ...backup); return done({ error }); };
      for (const it of items) {
        const k = tables.crs_courses.find((r) => r.id === it.course_id);
        if (k.version !== it.version) return undo("conflict");
        if (start <= (k.apply_from ?? "") || start > (k.apply_to ?? "9999")) return undo("overlap");
        const n = { ...k, id: crypto.randomUUID(), apply_from: start, version: 1, ...(it.price_in !== undefined ? { price_in: it.price_in } : {}) };
        Object.assign(k, { apply_to: dayBefore(start), version: k.version + 1 });
        if (it.mode !== "next") continue;
        tables.crs_courses.push(n);
        for (const t of ["crs_dishes", "crs_media_listings"]) tables[t]?.push(...tables[t].filter((r) => r.course_id === k.id).map((r) => ({ ...r, id: crypto.randomUUID(), course_id: n.id })));
        ids.push(n.id);
      }
      return overlaps() ? undo("overlap") : done({ ids });
    }
    if (name === "crs_term_cancel") {
      const k = tables.crs_courses.find((r) => r.id === args.p_id);
      if (!(k.apply_from > new Date().toISOString().slice(0, 10)) || (tables.crs_publish_log ?? []).some((l) => l.course_id === k.id)) return done("ng");
      tables.crs_courses.splice(tables.crs_courses.indexOf(k), 1);
      for (const o of tables.crs_courses) if (o.family_id === k.family_id && o.apply_to === dayBefore(k.apply_from)) o.apply_to = k.apply_to;
      return done("ok");
    }
    const { p } = args;
    const { dishes, ...row } = p;
    const t = tables.crs_courses ??= [];
    let id = row.id;
    if (id) {
      const k = t.find((r) => r.id === id && r.version === row.version);
      if (!k) return done("conflict");
      const before = { ...k };
      Object.assign(k, row, { version: k.version + 1 });
      if (overlaps()) { Object.assign(k, before); return done("overlap"); }
    } else { id = crypto.randomUUID(); t.push({ ...row, id, family_id: id, version: 1 }); }
    tables.crs_dishes = [...(tables.crs_dishes ?? []).filter((d) => d.course_id !== id), ...dishes.map((d: any, i: number) => ({ ...d, course_id: id, seq: i + 1 }))];
    return done(id);
  };
  const storage = { from: (bucket: string) => ({ upload: (path: string, bytes: Uint8Array) => ((tables._files ??= []).push({ bucket, path, size: bytes.length }), Promise.resolve({ error: null })) }) };
  return { from, rpc, storage } as any;
}
const DISHES = ["前菜3種盛り合わせ", "鮮魚のカルパッチョ", "大人のチキン南蛮", "ひな鳥半身揚げ", "キジ焼き丼", "本日の甘味"].map((name) => ({ name, note: name === "本日の甘味" ? "+100円（税込）でグレードアップ" : "" }));
const UME = {
  store_id: S1, brand_id: B1, name: "梅コース", headline: "キジ焼き丼+大人のチキン南蛮", prefix: "忘年会に◎", price_in: 5500, drink_plan_id: DRINK,
  description: "当店自慢の参鶏湯を召し上がれる短時間滞在に最適なコース！田町での飲み会、宴会、接待、忘年会など各種宴会にぜひご利用ください！",
  net_reservation: true, status: "draft", stay_minutes: 120,
};
const BRANDS = [{ id: B1, store_id: S1, name: "鳥一代", customer_area: "田町、田町駅", review_menu: ["参鶏湯", "焼き鳥", "お酒"] }, { id: B2, store_id: S2, name: "鶏武者", customer_area: "川崎、田町", review_menu: [] }];
async function world() {
  const t: Record<string, any[]> = {
    users: [{ id: ADMIN, role: "CEO", is_active: true, is_master: true }, { id: TENCHO, role: "TENCHO", is_active: true, is_master: false }],
    corporations: [{ id: CORP }],
    stores: [{ id: S1, name: "一", is_active: true, corporation_id: CORP }, { id: S2, name: "二", is_active: true, corporation_id: CORP }],
    user_stores: [{ user_id: TENCHO, store_id: S1 }],
    shukyaku_brands: BRANDS,
    crs_drink_plans: [{ id: DRINK, corporation_id: CORP, name: "2時間", minutes: 120, body: "生ビール・ハイボール" }],
  };
  const sb = fakeDb(t), admin = await callerOf(sb, ADMIN), tencho = await callerOf(sb, TENCHO);
  const { id } = await handle(sb, admin, { action: "save", course: UME, dishes: DISHES });
  const sheet = () => handle(sb, admin, { action: "preview", id, media: "tabelog" });
  return { t, sb, admin, tencho, id: id as string, sheet };
}

Deno.test("権限: 他店は403、店長は変えられない", async () => {
  const { sb, admin, tencho, id } = await world();
  const other = (await handle(sb, admin, { action: "save", course: { ...UME, store_id: S2, brand_id: B2 }, dishes: [] })).id;
  await rejects(() => handle(sb, tencho, { action: "get", id: other }), 403);
  await rejects(() => handle(sb, tencho, { action: "list", storeId: S2 }), 403);
  for (const action of ["save", "copy", "delete", "drink_save", "drink_delete", "override_set", "mark_published", "media_set", "mark_removed", "terms_add", "term_cancel"]) await rejects(() => handle(sb, tencho, { action, id, course: UME, dishes: [] }), 403);
  const l = await handle(sb, tencho, { action: "list" });
  eq([l.stores.length, l.courses.length, l.drinks[0].courses.length], [1, 1, 1]);
});
Deno.test("税抜・コース名・コース内容", () => {
  eq([taxOut(5500), taxOut(5000), taxOut(0)], [5000, null, null]);
  const d = { minutes: 120, body: "生ビール" };
  eq(courseTitle(UME, DISHES, d), "忘年会に◎【キジ焼き丼+大人のチキン南蛮＜梅コース＞】2H飲み放題付全6品5000円(税込5500円)");
  eq(courseTitle({ name: "竹コース", price_in: 5000 }, [], { minutes: 90 }), "【竹コース】90分飲み放題税込5000円");
  eq(courseTitle({ name: "松コース", price_in: 6600 }, DISHES, null), "【松コース】全6品6000円(税込6600円)");
  eq(courseContent({ top_note: "クーポン", dishes_note: "" }, [{ name: "甘味", note: "増量可" }], d), "クーポン\n\n◆甘味（増量可）\n\n＜飲み放題内容＞\n生ビール");
  eq(courseContent({}, [{ name: "甘味" }], null), "◆甘味");
});
Deno.test("字数超えは赤で出て、入れ終わりにできない", async () => {
  const { sb, admin, id, sheet } = await world();
  await handle(sb, admin, { action: "override_set", id, media: "tabelog", key: "title", value: "あ".repeat(101) });
  const p = await sheet();
  eq([p.items[0].len, p.items[0].over, p.items[0].overridden], [101, true, true]);
  await rejects(() => handle(sb, admin, { action: "mark_published", id, media: "tabelog", sig: p.sig }), 400);
  await handle(sb, admin, { action: "override_set", id, media: "tabelog", key: "title", value: null });
  eq((await sheet()).items[0].over, false);
  eq(preview("tabelog", { ...UME, caution: "1\r\n2" }, [], null, null)!.find((x: any) => x.key === "precaution")!.len, 3);
});
Deno.test("点検①〜⑦", () => {
  const w = (c: any, ds: any[] = DISHES, today = "2026-12-24", o = {}) => warnings({ ...UME, ...c }, ds, o, BRANDS, today);
  const has = (list: string[], s: string) => { if (!list.some((x) => x.includes(s))) throw new Error(`「${s}」が無い: ${JSON.stringify(list)}`); };
  eq(w({}), ["説明に「参鶏湯」がありますが、料理の一覧にありません"]); // 梅の実データは③だけ
  eq(w({}, [...DISHES, { name: "サムゲタン" }]), []);
  has(w({ description: "全5品です" }), "5品"); // ①
  has(w({ description: "川崎で人気" }), "川崎"); // ②（自分の店と同じ「田町」は出ない）
  has(w({ price_in: null }), "100円未満"); // ④
  has(w({ price_in: 99 }), "100円未満");
  has(w({ top_note: "税込4,500円" }), "税込4500円"); // ⑤
  eq(w({ description: "+税込100円で追加、税込5500円" }), []);
  has(w({ ends_on: "2026-12-01" }), "過ぎて"); // ⑥
  has(w({}, DISHES, "2027-01-05"), "忘年会"); // ⑦
  has(w({ prefix: "新年会に" }, DISHES, "2027-03-01"), "新年会");
});
Deno.test("conflict: 古い版では上書きしない", async () => {
  const { sb, admin, id } = await world();
  await handle(sb, admin, { action: "save", course: { ...UME, id, version: 1, price_in: 6600 }, dishes: DISHES });
  await rejects(() => handle(sb, admin, { action: "save", course: { ...UME, id, version: 1 }, dishes: [] }), 409);
  eq((await handle(sb, admin, { action: "get", id })).course.price_in, 6600);
});
Deno.test("入れ終わりの後に直すと「変更あり」", async () => {
  const { sb, admin, id, sheet } = await world();
  const state = async () => (await handle(sb, admin, { action: "list" })).courses[0].media.tabelog;
  eq(await state(), "未記録");
  const p = await sheet();
  await rejects(() => handle(sb, admin, { action: "mark_published", id, media: "tabelog", sig: "古い" }), 409);
  await handle(sb, admin, { action: "mark_published", id, media: "tabelog", sig: p.sig, mediaCourseId: "123" });
  eq(await state(), "反映済み");
  await handle(sb, admin, { action: "drink_save", id: DRINK, name: "2時間", minutes: 120, body: "ビールだけ" });
  eq(await state(), "変更あり");
  const q = await sheet();
  eq(q.items.filter((x: any) => x.changed).map((x: any) => x.key), ["content"]);
  eq(q.mediaCourseId, "123");
});
Deno.test("コピーは下書きで、媒体の番号は写らない／下書き以外は消せない／使用中の飲み放題は消せない", async () => {
  const { sb, t, admin, id, sheet } = await world();
  await handle(sb, admin, { action: "save", course: { ...UME, id, version: 1, status: "active" }, dishes: DISHES });
  await handle(sb, admin, { action: "mark_published", id, media: "tabelog", sig: (await sheet()).sig, mediaCourseId: "123" });
  const { ids } = await handle(sb, admin, { action: "copy", id, storeIds: [S2] });
  const g = await handle(sb, admin, { action: "get", id: ids[0] });
  eq([g.course.store_id, g.course.status, g.dishes.length, g.listings.length, t.crs_media_listings.length], [S2, "draft", 6, 0, 1]);
  await rejects(() => handle(sb, admin, { action: "delete", id }), 400);
  await rejects(() => handle(sb, admin, { action: "drink_delete", id: DRINK }), 400);
  await handle(sb, admin, { action: "delete", id: ids[0] });
  eq(JSON.stringify(t.gbp_audit).includes("参鶏湯"), false);
});
Deno.test("写真は自分の置き場だけ", async () => {
  const { sb, admin } = await world();
  await rejects(() => handle(sb, admin, { action: "save", course: { ...UME, photo_url: "https://example.com/a.jpg" }, dishes: [] }), 400);
});
Deno.test("媒体ごとの字数の数え方", () => {
  const a = "【きじ焼き丼+ひな鳥半身揚げ＜梅コース＞】120分飲み放題付全6品5000円(税込5500円)";
  const b = "【きじ焼き丼+大人のチキン南蛮＜梅コース＞】120分飲み放題付全6品5000円(税込5500円)";
  eq([countChars("hotpepper", a), countChars("gnavi", b), countChars("tabelog", b), countChars("hotpepper", "ｱ a\nあ")], [39.5, 41, 48, 2.5]);
const name = (m: string, key: string, headline: string) => preview(m, { ...UME, headline, prefix: "忘年会に◎" }, DISHES, { minutes: 120 }, null)!.find((x: any) => x.key === key)!;
  // 入るまで短くする: 税抜を省く → 季節の言葉も省く → それでも長ければ知らせる
  eq([name("gnavi", "COURSE_NAME", "あ".repeat(12)).value.includes("5000円(税込"), name("gnavi", "COURSE_NAME", "あ".repeat(21)).value.startsWith("忘年会に◎"), name("gnavi", "COURSE_NAME", "あ".repeat(21)).value.includes("5000円(")], [true, true, false]);
  eq([name("hotpepper", "courseName", "あ".repeat(20)).value.startsWith("【"), name("hotpepper", "courseName", "あ".repeat(20)).over, name("hotpepper", "courseName", "あ".repeat(40)).over], [true, false, true]);
});
const DRINKS = "乾杯に\n\n【ビール】\n生ビール♪\n瓶ビール\n【サワー】\nレモン\nライム\n◆◆◆◆スペシャル飲み放題◆◆◆◆\n特別\n【日本酒】冷酒";
Deno.test("飲み放題の区切りと、ぐるなびの分類", () => {
  const s = drinkSections(DRINKS);
  eq([s.intro, s.sections.map((x: any) => x.name)], ["乾杯に", ["ビール", "サワー", "◆◆◆◆スペシャル飲み放題◆◆◆◆", "日本酒"]]);
  const hp = preview("hotpepper", UME, DISHES, { minutes: 120, body: DRINKS }, null)!;
  eq(["freeDrinkCatch", "freeDrink01_body", "freeDrink02_body", "freeDrink04_kind"].map((k) => hp.find((x: any) => x.key === k)!.value), ["乾杯に", "生ビール♪ 瓶ビール", "レモン/ライム", "【日本酒】"]);
  eq(hp.find((x: any) => x.key === "courseMenuDetail")!.value.includes("生ビール"), false);
  eq(["【ビール】", "ハイボール", "国産ウイスキー", "焼酎お茶割り", "ノンアルコールビール", "◆◆スペシャル◆◆"].map(gnaviDrinkKind), ["ビール", "ウィスキー", "ウィスキー", "その他", "ノンアルコール", "その他：スペシャル"]);
  const many = preview("hotpepper", UME, DISHES, { minutes: 120, body: "【あ】\nい\n".repeat(21) }, null)!;
  eq(blockers(many).some((x: string) => x.includes("20個まで")), true);
});
Deno.test("行数の上限・必須・減った箱", () => {
  const g = preview("gnavi", { ...UME, caution: "※一つ※二つ" }, DISHES, { minutes: 120, body: "【ビール】\n1\n2\n3\n4\n5\n6" }, null)!;
  const ng = blockers(g);
  eq([ng.some((x: string) => x.includes("5行を超えています")), ng.some((x: string) => x.includes("注文可能な人数（最小）が空"))], [true, true]);
  eq(g.filter((x: any) => x.key.startsWith("NOTICE")).map((x: any) => x.value), ["一つ", "二つ"]);
  eq(blockers(preview("hotpepper", { ...UME, dishes_note: "a\n".repeat(50) + "b" }, DISHES, null, null)!).some((x: string) => x.includes("50行")), true);
  const gone = preview("hotpepper", UME, DISHES, null, { published_snapshot: { freeDrink01_kind: "ビール" } })!.find((x: any) => x.key === "freeDrink01_kind")!;
  eq([gone.value, gone.changed, gone.fixed], ["", true, true]);
});
Deno.test("媒体だけの言い換えは、ほかの媒体に影響しない", async () => {
  const { sb, admin, id } = await world();
  const get = (media: string) => handle(sb, admin, { action: "preview", id, media });
  await handle(sb, admin, { action: "override_set", id, media: "hotpepper", key: "courseCopy", value: "川崎で全9品" });
  eq((await get("tabelog")).items.find((x: any) => x.key === "description").value, UME.description);
  eq((await get("gnavi")).items.find((x: any) => x.key === "COURSE_EXP").value, UME.description);
  const w = (await get("tabelog")).warnings.join();
  eq([w.includes("川崎"), w.includes("9品")], [true, true]);
  // コースを直すと、言い換えていない媒体だけが追いかける
  await handle(sb, admin, { action: "save", course: { ...UME, id, version: 1, description: "新しい説明" }, dishes: DISHES });
  eq((await get("hotpepper")).items.find((x: any) => x.key === "courseCopy").value, "川崎で全9品");
  eq((await get("gnavi")).items.find((x: any) => x.key === "COURSE_EXP").value, "新しい説明");
});

const T = "2026-12-24";
Deno.test("時期の区分と、媒体だけの言葉（字数に入り、短くしても省かない）", () => {
  eq([{ status: "draft" }, { status: "ended" }, { apply_to: "2026-12-23" }, { apply_from: "2027-01-01" }, { apply_from: T, apply_to: T }].map((c) => phaseOf(c, T)), ["draft", "past", "past", "next", "now"]);
  const listing = { title_prefix: "【食べログ限定】", extra_text: "限定の特典あり" };
  const get = (items: any[], key: string) => items.find((x) => x.key === key);
  const plain = preview("tabelog", UME, DISHES, null, null)!, deco = preview("tabelog", UME, DISHES, null, listing)!;
  eq([get(deco, "title").value, get(deco, "title").len], ["【食べログ限定】" + get(plain, "title").value, get(plain, "title").len + 8]);
  eq([get(deco, "content").value, get(deco, "content").len], ["限定の特典あり\n\n" + get(plain, "content").value, get(plain, "content").len + 9]);
  const g = get(preview("gnavi", { ...UME, headline: "あ".repeat(12), prefix: "忘年会に◎" }, DISHES, { minutes: 120 }, listing)!, "COURSE_NAME");
  eq([g.value.startsWith("【食べログ限定】"), g.value.includes("5000円(")], [true, false]);
  eq(get(preview("tabelog", UME, DISHES, null, { ...listing, overrides: { title: "言い換え" } })!, "title").value, "【食べログ限定】言い換え");
});
Deno.test("状態の6種類", () => {
  const snap = (c: any) => ({ published_snapshot: Object.fromEntries(preview("tabelog", c, DISHES, null, null)!.map((x: any) => [x.key, x.value])) });
  const a = { ...UME, id: "a", family_id: "a", status: "active", apply_to: "2026-12-31" }, n = { ...a, id: "n", apply_from: "2027-01-01", apply_to: null, price_in: 6000 };
  const s = (c: any, l: any, o: any = {}) => stateOf("tabelog", c, DISHES, null, l, { today: T, family: [a, n], ...o });
  eq([s(a, { enabled: false }), s(a, { ...snap(a), enabled: false }), s(a, null), s(n, snap(a)), s(a, snap(a))], ["出さない", "取り下げが必要", "未記録", "変更あり", "反映済み"]);
  eq(s(a, snap(n), { logs: [{ course_id: "n", media: "tabelog", kind: "published", at: "1" }] }), "次の内容を反映済み");
  eq(s(a, snap(a), { today: "2027-01-05", family: [a] }), "取り下げが必要");
});
Deno.test("作業: 使っていない媒体は出ない・14日以内・取り下げ", () => {
  const c = (id: string, o: any) => ({ id, family_id: id, name: id, status: "active", media: { tabelog: "未記録", hotpepper: "変更あり" }, ...o });
  const names = (list: any[], rec: string[] = []) => todosOf(list, rec, T).map((x: any) => `${x.courseId} ${x.media} ${x.kind} ${x.due}`);
  eq(names([c("a", {})]), ["a hotpepper change null"]);
  eq(names([c("a", {})], ["tabelog"]), ["a tabelog new null", "a hotpepper change null"]);
  eq(names([c("near", { apply_from: "2027-01-07" }), c("far", { apply_from: "2027-01-08" }), c("same", { apply_from: "2027-01-01", media: { tabelog: "反映済み" } })]), ["near hotpepper change 2027-01-07"]);
  const gone = { tabelog: "取り下げが必要" };
  eq(names([c("old", { family_id: "f", apply_to: "2026-11-30", media: gone }), c("last", { family_id: "f", apply_to: "2026-12-01", media: gone })]), ["last tabelog remove null"]);
});
Deno.test("点検⑧と、これからの内容の季節・ほかの媒体の名前", () => {
  const c = { ...UME, id: "a", family_id: "a" }, end = "年明けの内容が、まだ作られていません";
  const has = (course: any, today: string, family: any[], s: string, ls: any[] = []) => allWarnings(course, DISHES, ls, BRANDS, today, family).some((x: string) => x.includes(s));
  eq([has(c, T, [c], end), has(c, "2026-12-14", [c], end), has(c, T, [c, { ...c, id: "n", apply_from: "2027-01-01" }], end)], [true, false, false]);
  eq(has({ ...c, apply_from: "2027-01-01" }, T, [c], "忘年会"), true);
  eq(has(c, T, [c], "ホットペッパー」の名前", [{ media: "tabelog", extra_text: "ホットペッパー限定" }]), true);
});
Deno.test("時期を作る: overlap・conflict の言葉、過去は保存を断る、記録は全部の内容に付く", async () => {
  const { sb, t, admin, id, sheet } = await world();
  const add = (start: string, version: number, cid = id) => handle(sb, admin, { action: "terms_add", start, items: [{ course_id: cid, version, mode: "next", price_in: 6000 }] });
  const msg = async (f: () => Promise<unknown>) => { try { await f(); } catch (e) { return (e as Error).message; } return ""; };
  await handle(sb, admin, { action: "save", course: { ...UME, id, version: 1, status: "active" }, dishes: DISHES });
  eq((await msg(() => add("2999-01-01", 1))).includes("ほかの人が先に"), true);
  const next = (await add("2999-01-01", 2)).ids[0];
  eq(await msg(() => handle(sb, admin, { action: "save", course: { ...UME, id, version: 3, status: "active", apply_to: null }, dishes: DISHES })), "同じコースの別の内容と、期間が重なっています");
  eq(await msg(() => add("3000-01-01", 3)), "同じコースの別の内容と、期間が重なっています");
  await handle(sb, admin, { action: "media_set", id: next, media: "gnavi", enabled: false, title_prefix: "【限定】" });
  await handle(sb, admin, { action: "mark_published", id, media: "tabelog", sig: (await sheet()).sig, mediaCourseId: "123" });
  eq(t.crs_media_listings.filter((l) => l.media === "tabelog").map((l) => [l.media_course_id, !!l.published_snapshot]), [["123", true], ["123", true]]);
  const g = await handle(sb, admin, { action: "get", id: next });
  eq([g.terms.map((x: any) => x.phase), g.logs.length], [["now", "next"], 1]);
  eq((await handle(sb, admin, { action: "log_get", logId: g.logs[0].id })).items[0].label, "コース名");
  await rejects(() => handle(sb, admin, { action: "term_cancel", id }), 400);
  await handle(sb, admin, { action: "term_cancel", id: next });
  eq((await handle(sb, admin, { action: "get", id })).terms.length, 1);
  // 媒体に出さない → 取り下げ終わった
  await handle(sb, admin, { action: "media_set", id, media: "tabelog", enabled: false });
  await handle(sb, admin, { action: "mark_removed", id, media: "tabelog" });
  eq((await handle(sb, admin, { action: "list" })).courses[0].media.tabelog, "出さない");
  const copied = (await handle(sb, admin, { action: "copy", id, storeIds: [S2] })).ids[0];
  eq((await handle(sb, admin, { action: "get", id: copied })).listings.map((l: any) => [l.media, l.enabled, l.published_at]), [["tabelog", false, undefined]]);
  t.crs_courses.find((k) => k.id === id).apply_to = "2000-01-01";
  await rejects(() => handle(sb, admin, { action: "save", course: { ...UME, id, version: 3 }, dishes: [] }), 400);
});

// ---- 第3段: 食べログ ----
const ACC = U(9), NO = "555";
const fieldsOf = (course: any, dishes: any[], drink: any) => {
  const v = Object.fromEntries(preview("tabelog", course, dishes, drink, null)!.map((x: any) => [x.key, x.value]));
  return {
    title: v.title, real_price: String(course.price_in ?? ""), catalog_price: "", food_count: String(dishes.length), description: v.description, content: v.content,
    precaution: v.precaution, owner_question1: v.owner_question1, yoyaku_accept_flag: "1", freedrink_flag: drink ? "1" : "0",
    published_on: "", expired_on: "", member_set: "0", min_member: "2", max_member: "4",
  };
};
const msgOf = async (f: () => Promise<unknown>) => { try { await f(); } catch (e) { return (e as Error).message; } return ""; };
const DRINK_ROW = { id: DRINK, corporation_id: CORP, name: "2時間", minutes: 120, body: "生ビール・ハイボール" };

Deno.test("食べログの形から台帳へ: 往復して同じなら言い換えを作らない", () => {
  const dishes = [{ name: "前菜", note: "" }, { name: "甘味", note: "+100円（税込）でグレードアップ" }];
  const course = { ...UME, status: "active", top_note: "クーポンあり", dishes_note: "※仕入れで変わります", min_people: null };
  const f = fieldsOf(course, dishes, DRINK_ROW), p = parseTabelog(f, true, [DRINK_ROW]);
  eq([p.course.name, p.course.headline, p.course.prefix, p.course.price_in, p.course.top_note, p.course.dishes_note], ["梅コース", UME.headline, "忘年会に◎", 5500, "クーポンあり", "※仕入れで変わります"]);
  eq([p.dishes, p.drink!.id, p.course.min_people, p.course.net_reservation], [dishes, DRINK, null, true]);
  eq(tabelogOverrides(p.course, p.dishes, DRINK_ROW, f, true), {});
  // 行末の空白と改行の数の違いは同じ
  eq(tabelogOverrides(p.course, p.dishes, DRINK_ROW, { ...f, content: f.content.replace(/\n/g, " \r\n\n") }, true), {});
  eq(parseTabelog(f, true, []).drink, { id: null, name: "2H飲み放題", minutes: 120, body: DRINK_ROW.body });
});
Deno.test("食べログの形から台帳へ: 組み立てと違う欄は、元の文を言い換えに残す", () => {
  const f = { ...fieldsOf(UME, DISHES, null), title: "宴会に！【竹コース】3時間飲み放題 全7品 6,000円", content: "●前菜\n●甘味", food_count: "7", freedrink_flag: "0" };
  const p = parseTabelog(f, false, []), o: Record<string, string> = tabelogOverrides(p.course, p.dishes, null, f, false);
  eq([p.course.name, p.course.prefix, p.course.status, p.drink], ["竹コース", "宴会に！", "ended", null]);
  eq([o.title, o.content, o.food_count], [f.title, f.content, "7"]);
  const items = preview("tabelog", p.course, p.dishes, null, { overrides: o })!;
  eq(items.filter((x: any) => x.key in o).every((x: any) => sameText(x.value, o[x.key])), true);
});

async function pushWorld() {
  const w = await world(), { sb, t, admin, id } = w;
  t.crs_media_accounts = [{ id: ACC, store_id: S1, brand_id: B1, media: "tabelog", ext_id: "13041811", label: "x", is_active: true }];
  await handle(sb, admin, { action: "save", course: { ...UME, id, version: 1, status: "active" }, dishes: DISHES });
  await handle(sb, admin, { action: "mark_published", id, media: "tabelog", sig: (await w.sheet()).sig, mediaCourseId: NO });
  const fields = { ...fieldsOf({ ...UME, status: "active" }, DISHES, DRINK_ROW), description: "食べログだけ直っている説明", precaution: "古い注意" };
  t.crs_media_current = [{ account_id: ACC, media_course_id: NO, fields, listed: true, read_at: "2026-12-24T00:00:00Z" }];
  const get = () => handle(sb, admin, { action: "current_get", id, media: "tabelog" });
  const push = async (extra: any = {}) => {
    const c = await get();
    return handle(sb, admin, { action: "push_request", id, sig: c.sig, keys: ["description"], expected: { description: fields.description }, ...extra });
  };
  return { ...w, fields, get, push };
}
Deno.test("食べログ: 権限と、準備中の断り", async () => {
  const { sb, admin, tencho, id, get, push, t } = await pushWorld();
  Deno.env.delete("TABELOG_PUSH");
  for (const action of ["read_request", "push_request", "push_cancel", "import_preview", "import_apply"]) await rejects(() => handle(sb, tencho, { action, id, accountId: ACC }), 403);
  const c = await handle(sb, tencho, { action: "current_get", id, media: "tabelog" });
  eq([c.pushReady, c.items.filter((x: any) => x.differs).map((x: any) => x.key)], [false, ["description", "precaution"]]);
  eq(await msgOf(() => push()), "食べログへの自動入力は、まだ使えません（準備中）");
  eq(t.crs_push_jobs.length, 0);
  eq((await get()).accountId, ACC);
  t.crs_media_accounts[0].store_id = S2;
  await rejects(() => handle(sb, tencho, { action: "read_request", accountId: ACC }), 403);
  eq(admin.admin, true);
});
Deno.test("食べログ: 本文は台帳から作る・見ていた値が違えば断る・進行中は断る・二重に記録しない", async () => {
  const { sb, t, admin, id, fields, get, push } = await pushWorld();
  Deno.env.set("TABELOG_PUSH", "on");
  await rejects(() => push({ expected: { description: "別の値" } }), 409);
  await rejects(() => push({ keys: ["published_on"] }), 400);
  const { jobId } = await push({ changes: { description: "画面から来た本文", title: "x" } });
  const job = t.crs_push_jobs.find((j) => j.id === jobId);
  eq([job.changes, job.expected, job.media_course_id], [{ description: UME.description }, { description: fields.description }, NO]);
  await rejects(() => push(), 400); // 同じコースの番号を入れている間は断る
  const early = (await handle(sb, admin, { action: "read_request", accountId: ACC })).jobId; // 読み取りは、種類が違うので頼める
  await rejects(() => handle(sb, admin, { action: "read_request", accountId: ACC }), 400);
  await handle(sb, admin, { action: "push_cancel", jobId: early });
  const logs = () => t.crs_publish_log.length, before = logs();
  Object.assign(job, { status: "done", result: { verified: false } });
  await handle(sb, admin, { action: "push_status", jobId });
  eq(logs(), before);
  Object.assign(job, { result: { verified: true, fields: { ...fields, description: UME.description }, listed: true } });
  eq((await handle(sb, admin, { action: "push_status", jobId })).verified, true);
  await handle(sb, admin, { action: "push_status", jobId });
  await get();
  eq(logs(), before + 1);
  const snap = t.crs_media_listings.find((l) => l.course_id === id).published_snapshot;
  eq([snap.description, snap.precaution], [UME.description, "古い注意"]); // 入れていない項目は、今の食べログの値
  eq((await handle(sb, admin, { action: "list" })).courses[0].media.tabelog, "変更あり");
  // 順番待ちはやめられる。始まったあとはやめられない
  const r = (await handle(sb, admin, { action: "read_request", accountId: ACC })).jobId;
  await handle(sb, admin, { action: "push_cancel", jobId: r });
  await rejects(() => handle(sb, admin, { action: "push_cancel", jobId }), 400);
  // 過去の内容は断る
  t.crs_courses.find((k) => k.id === id).apply_to = "2000-01-01";
  eq((await msgOf(() => push())).includes("過去の内容"), true);
  Deno.env.delete("TABELOG_PUSH");
});
Deno.test("取り込み: 取り込んだ直後は反映済み・掲載していない物は終了・同じ番号は作らない", async () => {
  const { sb, t, admin } = await pushWorld();
  const a = fieldsOf({ ...UME, name: "竹コース", status: "active" }, DISHES, DRINK_ROW);
  const b = { ...fieldsOf({ ...UME, name: "松コース" }, DISHES, DRINK_ROW), title: "【松コース】2H飲み放題 特別", content: "●前菜\n＜飲み放題内容＞\nビールだけ" };
  t.crs_media_current.push({ account_id: ACC, media_course_id: "1", fields: a, listed: true, read_at: "2026-12-24T01:00:00Z" },
    { account_id: ACC, media_course_id: "2", fields: b, listed: false, read_at: "2026-12-24T01:00:00Z" });
  const p = await handle(sb, admin, { action: "import_preview", accountId: ACC });
  eq(p.courses.map((c: any) => [c.mediaCourseId, c.registered]).sort(), [["1", false], ["2", false], [NO, true]]);
  await rejects(() => handle(sb, admin, { action: "import_apply", accountId: ACC, mediaCourseIds: ["1"], sig: "古い" }), 409);
  const { ids } = await handle(sb, admin, { action: "import_apply", accountId: ACC, mediaCourseIds: ["1", "2", NO], sig: p.sig });
  eq([ids.length, t.crs_drink_plans.length], [2, 2]);
  const l = (await handle(sb, admin, { action: "list" })).courses;
  eq(ids.map((id: string) => { const c = l.find((x: any) => x.id === id); return [c.status, c.media.tabelog]; }), [["active", "反映済み"], ["ended", "未記録"]]);
  await rejects(() => handle(sb, admin, { action: "import_apply", accountId: ACC, mediaCourseIds: ["1"], sig: p.sig }), 400);
});
Deno.test("案内の「・」を料理と間違えない", () => {
  const p = parseTabelog({ title: "忘年会に◎【あ＜竹コース＞】2H飲み放題付全2品5000円(税込5500円)", real_price: "5500", food_count: "2", content: "★案内★\n・全メニューが飲み放題に♪\n\n◆前菜\n◆甘味\n+110円でグレードアップ\n\n終わりの文\n\n＜飲み放題内容＞\n生ビール" }, true, []);
  eq([p.dishes.map((d: any) => d.name + d.note), p.course.top_note, p.course.dishes_note, p.course.name], [["前菜", "甘味+110円でグレードアップ"], "★案内★\n・全メニューが飲み放題に♪", "終わりの文", "竹コース"]);
});
Deno.test("ネット予約の「非対応」を受け付けると読まない", () => {
  const f = (v: string, l: string) => parseTabelog({ title: "【竹コース】", yoyaku_accept_flag: v, yoyaku_accept_flag__label: l }, true, []).course.net_reservation;
  eq([f("0", "非対応"), f("1", "対応")], [false, true]);
});
Deno.test("【期間限定】は名前にしない", () => {
  const n = (title: string) => parseTabelog({ title }, true, []).course.name;
  eq([n("【期間限定】2H飲み放題プラン⇒2000円(税込2200円)当日利用可◎"), n("【食べログ限定コース】3000円")], ["2H飲み放題プラン", "食べログ限定コース"]);
});
Deno.test("いろいろな題名から、コースの名前を取り出す", () => {
  const n = (title: string) => parseTabelog({ title }, true, []).course.name;
  eq([
    n("忘年会に☆明太子とろろもつ鍋+信玄どりのねぎま串☆3時間飲み放題付/全8品/御田コース/5480円"),
    n("【忘年会に◎生ビール付3時間飲み放題】丸鶏の白炊き+雛鳥素揚げ全9品◆小紫5,980円"),
    n("【忘年会に◎生ビール付3時間飲み放題】極み白炊き+鮮魚3種◆日和コース全8品4,980円"),
    n("【2時間飲み放題】10都道府県日本酒プレミアム飲み放題〈全70種類〉"),
    n("☆期間限定☆生ビール付120分飲み放題2000円→1500円（税込1650円）"),
    n("12月も食べ飲み放題実施☆日〜木限定☆【王道の白もつ鍋+焼き鳥】2時間食べ飲み放題+全120種プラン4500円"),
  ], ["御田コース", "小紫コース", "日和コース", "10都道府県日本酒プレミアム飲み放題", "120分飲み放題", "王道の白もつ鍋+焼き鳥"]);
});
Deno.test("見出しの ◆…◆ は料理にしない", () => {
  eq(parseTabelog({ title: "x", content: "◆スタートセット◆\n・枝豆\n・唐揚げ\n\n◆食べ放題メニュー◆\n串" }, true, []).dishes.map((d: any) => d.name), ["枝豆", "唐揚げ"]);
});

// ---- 第4段: 媒体のログイン・ぐるなび ----
const SECRET = "Himitsu-Pass-123";
Deno.test("ログイン: ID とパスワードは返事・監査に出ない。本部・社長だけ。違うときは確かめ直さない", async () => {
  const { sb, t, admin, tencho } = await world();
  const msg = { action: "login_save", corporationId: CORP, media: "gnavi", label: "ぐるなび", login: "my-gnavi-id", password: SECRET, loginType: "group" };
  await rejects(() => handle(sb, tencho, msg), 403);
  await rejects(() => handle(sb, admin, { ...msg, media: "hitosara" }), 400);
  await rejects(() => handle(sb, admin, { ...msg, password: "" }), 400);
  const saved = await handle(sb, admin, msg), list = await handle(sb, admin, { action: "login_list" });
  const out = JSON.stringify([saved, list, t.gbp_audit]);
  eq([out.includes(SECRET), out.includes("my-gnavi-id"), list.logins[0].idHint, list.logins[0].loginType], [false, false, "my…", "group"]);
  await handle(sb, admin, { action: "login_check", id: saved.id });
  eq([t.crs_push_jobs[0].kind, t.crs_push_jobs[0].account_id, t.crs_push_jobs[0].login_id], ["discover", null, saved.id]);
  await rejects(() => handle(sb, admin, { action: "login_check", id: saved.id }), 400); // 順番待ちは1つ
  eq((await handle(sb, admin, { action: "push_status", jobId: t.crs_push_jobs[0].id })).kind, "discover");
  t.crs_media_logins[0].status = "failed";
  await rejects(() => handle(sb, admin, { action: "login_check", id: saved.id }), 400);
  // 注意を見て押したら、もう一度だけ試せる。1時間に3回間違えたら止める
  const j0 = t.crs_push_jobs[0], ago = (m: number) => new Date(Date.now() - m * 6e4).toISOString(), miss = (m: number) => ({ id: crypto.randomUUID(), kind: "discover", login_id: saved.id, status: "failed", error_kind: "auth_expired", created_at: ago(m) });
  Object.assign(j0, { status: "failed", error_kind: "auth_expired", created_at: ago(5) });
  t.crs_push_jobs.push(miss(20), miss(50));
  await rejects(() => handle(sb, admin, { action: "login_check", id: saved.id, again: true }), 400);
  t.crs_push_jobs.at(-1)!.created_at = ago(70);
  await rejects(() => handle(sb, tencho, { action: "login_check", id: saved.id, again: true }), 403);
  await handle(sb, admin, { action: "login_check", id: saved.id, again: true });
  eq([t.crs_media_logins[0].status, t.crs_push_jobs.filter((j) => j.status === "queued" || !j.status).length], ["new", 1]);
  t.crs_push_jobs.splice(1);
  Object.assign(t.crs_media_logins[0], { source: "env", status: "failed" });
  await handle(sb, admin, { action: "login_check", id: saved.id });
  eq(t.crs_media_logins[0].status, "new");
});
Deno.test("社内情報管理: ある登録を選んで使う。二重に作らない。パスワードだけ直せる。お店の結びから案を出す", async () => {
  const { sb, t, admin, tencho } = await world();
  const K1 = crypto.randomUUID(), K2 = crypto.randomUUID(), K3 = crypto.randomUUID(), K4 = crypto.randomUUID();
  t.info_ = [
    { id: K1, corp: CORP, media: "gnavi", login: "g-one-id", password: SECRET, stores: [S1] }, { id: K2, corp: CORP, media: "gnavi", login: "g-two-id", password: "", stores: [S2] },
    { id: K3, corp: CORP, media: "hitosara", login: "h-id", password: SECRET, stores: [S1] }, { id: K4, corp: crypto.randomUUID(), media: "gnavi", login: "other-id", password: SECRET, stores: [] },
  ];
  const l0 = await handle(sb, admin, { action: "login_list" });
  eq([l0.logins.length, l0.info.items.length, l0.info.items.map((k: any) => k.usable), JSON.stringify(l0).includes(SECRET) || JSON.stringify(l0).includes("g-one-id")], [0, 3, [true, true, false], false]);
  await rejects(() => handle(sb, tencho, { action: "login_link", credentialIds: [K1] }), 403);
  for (const x of [[], [K2], [K3], [K4], ["x"]]) await rejects(() => handle(sb, admin, { action: "login_link", credentialIds: x }), 400);
  eq((t.crs_media_logins ?? []).length, 0);
  await handle(sb, admin, { action: "login_link", credentialIds: [K1] });
  await handle(sb, admin, { action: "login_link", credentialIds: [K1] }); // 2回押しても1つ
  const login = t.crs_media_logins[0];
  eq([t.crs_media_logins.length, t.crs_push_jobs.length, t.crs_push_jobs[0].kind, login.source], [1, 1, "discover", "info"]);
  t.crs_media_found = [{ login_id: login.id, ext_id: "ga0r309", name: "まったく違う名前" }];
  const l1 = await handle(sb, admin, { action: "login_list" });
  eq([l1.info.items.some((k: any) => k.id === K1), l1.logins[0].credentialId, l1.logins[0].shops[0].suggest], [false, K1, { storeId: S1, brandId: B1 }]);
  await handle(sb, admin, { action: "login_save", id: login.id, label: "", password: "NewPass" });
  eq([t.info_[0].login, t.info_[0].password], ["g-one-id", "NewPass"]);
  await rejects(() => handle(sb, admin, { action: "login_save", corporationId: CORP, media: "gnavi", login: "g-one-id", password: "zz" }), 400);
  await rejects(() => handle(sb, tencho, { action: "login_save", id: login.id, password: "zz" }), 403);
  login.info_credential_id = null; // 社内情報管理で消された
  eq((await handle(sb, admin, { action: "login_list" })).logins[0].gone, true);
});
Deno.test("登録: ヒトサラは社内情報管理に入るだけ。ぐるなび・Retty は入れたら確かめる。使っていない印は登録で消える", async () => {
  const { sb, t, admin, tencho } = await world();
  const put = { action: "info_put", storeId: S1, brandId: B1, media: "hitosara", login: "hitosara-login", password: SECRET };
  await rejects(() => handle(sb, tencho, put), 403);
  for (const x of [{ media: "uber" }, { password: "" }, { brandId: B2 }, { brandId: null }]) await rejects(() => handle(sb, admin, { ...put, ...x }), 400);
  await handle(sb, admin, { action: "media_unused", storeId: S1, brandId: B1, media: "hitosara", unused: true });
  const list = () => handle(sb, admin, { action: "login_list" }), cell = (d: any, m: string) => loginBoard(d).units.find((u: any) => u.storeId === S1).cells.find((x: any) => x.media === m);
  eq(cell(await list(), "hitosara").state, "unused");
  const saved = await handle(sb, admin, put), d = await list();
  eq([cell(d, "hitosara").state, saved.checking, (t.crs_push_jobs ?? []).length, t.crs_media_unused.length], ["saved", false, 0, 0]);
  const out = JSON.stringify([saved, d, t.gbp_audit]);
  eq([out.includes(SECRET), out.includes("hitosara-login")], [false, false]);
  await handle(sb, admin, { action: "info_put", credentialId: saved.id, password: "zzz" });
  eq([t.info_[0].login, t.info_[0].password], ["hitosara-login", "zzz"]);
  await rejects(() => handle(sb, admin, { action: "info_put", credentialId: crypto.randomUUID(), password: "zzz" }), 400);
  // 手がかり（つながり・ID・広告費）が無い媒体は「載せていない」。人が「載せている」と決めたら「未登録」
  eq([cell(d, "gnavi").state, cell(d, "gnavi").by], ["unused", "guess"]);
  await handle(sb, admin, { action: "media_unused", storeId: S1, brandId: B1, media: "gnavi", unused: false });
  eq([cell(await list(), "gnavi").state, t.crs_media_unused[0].used], ["none", true]);
  await handle(sb, admin, { ...put, media: "gnavi", loginType: "group" });
  eq([cell(await list(), "gnavi").state, t.crs_media_logins[0].login_type, t.crs_push_jobs[0].kind], ["checking", "group", "discover"]);
  const r = await handle(sb, admin, { ...put, media: "retty", login: "r-login" });
  eq([r.checking, cell(await list(), "retty").state, t.crs_media_logins[1].media, t.crs_push_jobs[1].kind], [true, "checking", "retty", "discover"]);
});
Deno.test("登録の表: 看板の見分け・全店共通の ID・お店が決まっていない物・決めたら表に入る", async () => {
  const stores = [{ id: "s", name: "鶏武者 川崎店", corporationId: "c", brands: [{ id: "t", name: "匠味" }, { id: "m", name: "鶏武者" }] }];
  const k = (id: string, media: string, service: string, storeIds: string[], ready = true) => ({ id, media, service, storeIds, ready, idHint: "", covered: false });
  const d: any = { stores, unused: [], logins: [{ id: "l", media: "tabelog", credentialId: null, status: "ok", job: null, shops: [{ extId: "1", name: "匠味 川崎店", account: { storeId: "s", brandId: "t" } }, { extId: "2", name: "鶏武者 川崎店", account: null, suggest: { storeId: "s", brandId: "m" } }, { extId: "3", name: "？", account: null, suggest: null }] }],
    info: { items: [k("a", "gnavi", "ぐるなび", ["s"]), k("b", "gnavi", "ぐるなび（匠味）", ["s"], false), k("e", "hotpepper", "ホットペッパー", [])] } };
  const states = () => loginBoard(d).units.map((u: any) => u.cells.map((x: any) => x.state).join(" "));
  eq(states(), ["connected empty none none none", "found ready none none none"]);
  eq([loginBoard(d).loose.map((x: any) => x.id), loginBoard(d).shops.map((x: any) => x.shop.extId)], [["e"], ["3"]]);
  d.logins[0].status = "failed"; d.info.items[2].storeIds = ["s"];
  eq([states(), loginBoard(d).loose.length], [["failed empty none none none", "found ready ready none none"], 0]);
  // 主な看板の ID と思った物が、入ってみたら別の看板のお店だった（黒霧屋 新横浜のぐるなび＝うお蔵）
  const u = { stores: [{ id: "k", name: "黒霧屋 新横浜", brands: [{ id: "u", name: "うお蔵" }, { id: "kk", name: "黒霧屋" }] }], info: { items: [] },
    logins: [{ id: "g", media: "gnavi", credentialId: "x", service: "ぐるなび", storeIds: ["k"], status: "ok", job: null, shops: [{ extId: "9", name: "うお蔵 新横浜店", account: null, suggest: { storeId: "k", brandId: "u" } }] }] };
  eq(loginBoard(u).units.map((x: any) => x.cells[1].state), ["found", "none"]);
  const { sb, t, admin } = await world(), K = crypto.randomUUID();
  t.info_ = [{ id: K, corp: CORP, media: "gnavi", login: "idididid", password: SECRET, stores: [] }];
  await handle(sb, admin, { action: "login_link", credentialIds: [K] });
  t.crs_media_found = [{ login_id: t.crs_media_logins[0].id, ext_id: "ga1", name: "鳥一代 一" }];
  await handle(sb, admin, { action: "account_link", loginId: t.crs_media_logins[0].id, extId: "ga1", storeId: S1, brandId: B1 });
  eq(t.info_[0].stores, [S1]); // つないだら、社内情報管理にもお店が入る
});
Deno.test("つなぐ: 一覧にある番号とその店の看板だけ。つないだら読む。外しても台帳は残る", async () => {
  const { sb, t, admin, id } = await world();
  const login = (await handle(sb, admin, { action: "login_save", corporationId: CORP, media: "gnavi", login: "idididid", password: SECRET })).id;
  t.crs_media_found = [{ login_id: login, ext_id: "ga0r309", name: "鳥一代 一" }];
  eq((await handle(sb, admin, { action: "login_list" })).logins[0].shops[0].suggest, { storeId: S1, brandId: B1 });
  const link = { action: "account_link", loginId: login, extId: "ga0r309", storeId: S1, brandId: B1 };
  await rejects(() => handle(sb, admin, { ...link, extId: "ga9999x" }), 400);
  await rejects(() => handle(sb, admin, { ...link, brandId: B2 }), 400);
  const { accountId } = await handle(sb, admin, link);
  eq([t.crs_push_jobs[0].kind, t.crs_push_jobs[0].account_id], ["read", accountId]);
  await rejects(() => handle(sb, admin, link), 400);
  await rejects(() => handle(sb, admin, { action: "login_delete", id: login }), 400);
  const shop = (await handle(sb, admin, { action: "login_list" })).logins[0].shops[0];
  eq([shop.account.storeName, shop.account.brandName, shop.account.courses], ["一", "鳥一代", 1]);
  await handle(sb, admin, { action: "account_unlink", accountId });
  eq([t.crs_media_accounts[0].is_active, t.crs_push_jobs[0].status, t.crs_courses.some((k) => k.id === id)], [false, "cancelled", true]);
  eq((await handle(sb, admin, link)).accountId, accountId);
});
const gnaviFields = (course: any) => ({
  COURSE_NAME: "【梅コース】ぐるなびの名前", COURSE_EXP: "ぐるなびの説明", COURSE_ALL_EAT_CONTENT: "◆前菜\n◆甘味", COURSE_BASE_PRICE_TAX_IN: "6,000", COURSE_DISCOUNT_PRICE_TAX_IN: String(course.price_in),
  minPeople: "2", maxPeople: "8", MENUNOTE: "", COURSE_ALL_DRINK_TIME: "120", drink01_body: "生ビール", NOTICE01: "2名様から", COURSE_USING_FLG: "1",
});
Deno.test("ぐるなび: 台帳の形にする。組み立てと違う欄は言い換えに残る", () => {
  const f = gnaviFields(UME), p = parseGnavi(f, true, []);
  eq([p.course.name, p.course.price_in, p.course.list_price_in, p.course.caution, p.dishes.map((d: any) => d.name), p.drink!.minutes, p.drink!.body], ["梅コース", 5500, 6000, "2名様から", ["前菜", "甘味"], 120, "【飲み物1】\n生ビール"]);
  const o = mediaOverrides("gnavi", p.course, p.dishes, { ...p.drink, id: "x" }, f, true), now: any = gnaviValues(f);
  eq(preview("gnavi", p.course, p.dishes, p.drink, { overrides: o })!.filter((x: any) => x.key in now).every((x: any) => sameText(x.value, now[x.key])), true);
});
Deno.test("ぐるなび: 取り込みは同じ名前の今の内容に結ぶ。書くのは GNAVI_PUSH が on のときだけ", async () => {
  const { sb, t, admin, id } = await world();
  await handle(sb, admin, { action: "save", course: { ...UME, id, version: 1, status: "active" }, dishes: DISHES });
  t.crs_media_accounts = [{ id: ACC, store_id: S1, brand_id: B1, media: "gnavi", ext_id: "ga0r309", label: "x", is_active: true }];
  const f = { ...gnaviFields(UME), COURSE_NAME: "【梅 コース】ぐるなびの名前" };
  t.crs_media_current = [{ account_id: ACC, media_course_id: "3", fields: f, listed: true, read_at: "2026-12-24T00:00:00Z" }];
  const p = await handle(sb, admin, { action: "import_preview", accountId: ACC });
  eq([p.media, p.courses[0].linkTo.id, p.courses[0].title], ["gnavi", id, f.COURSE_NAME]);
  await rejects(() => handle(sb, admin, { action: "import_apply", accountId: ACC, mediaCourseIds: ["3"], links: { "3": U(99) }, sig: p.sig }), 409);
  eq((await handle(sb, admin, { action: "import_apply", accountId: ACC, mediaCourseIds: ["3"], links: { "3": id }, sig: p.sig })).ids, [id]);
  const l = t.crs_media_listings.find((l) => l.course_id === id && l.media === "gnavi");
  eq([t.crs_courses.length, l.media_course_id, l.published_snapshot.COURSE_EXP, l.overrides.COURSE_EXP], [1, "3", "ぐるなびの説明", "ぐるなびの説明"]);
  eq((await handle(sb, admin, { action: "list" })).courses[0].media.gnavi, "反映済み");
  // 台帳を直して、ぐるなびに入れる
  await handle(sb, admin, { action: "override_set", id, media: "gnavi", key: "COURSE_EXP", value: "新しい説明" });
  const c = await handle(sb, admin, { action: "current_get", id, media: "gnavi" });
  eq([c.pushReady, c.items.find((x: any) => x.key === "COURSE_EXP").writable], [false, true]);
  const push = { action: "push_request", id, media: "gnavi", sig: c.sig, keys: ["COURSE_EXP"], expected: { COURSE_EXP: f.COURSE_EXP } };
  Deno.env.set("TABELOG_PUSH", "on");
  await rejects(() => handle(sb, admin, push), 400);
  Deno.env.set("GNAVI_PUSH", "on");
  const { jobId } = await handle(sb, admin, push);
  eq(t.crs_push_jobs.find((j) => j.id === jobId).changes, { COURSE_EXP: "新しい説明" });
  Deno.env.delete("GNAVI_PUSH"); Deno.env.delete("TABELOG_PUSH");
});

// ---- 写真 ----
// 幅と高さだけが正しい、小さな JPEG
const jpeg = (w: number, h: number, pad = 0) => "data:image/jpeg;base64," + btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xd9) + "0".repeat(pad));

Deno.test("写真: 初めの切り抜きは真ん中・いっぱい。枠の外と違う比は断る。引き伸ばさない", () => {
  eq(initialCrop("tabelog", 1600, 1200), { x: 0.125, y: 0, w: 0.75, h: 1 });
  eq(["gnavi", "hotpepper"].map((m) => initialCrop(m, 900, 1200)), Array(2).fill({ x: 0, y: 0.125, w: 1, h: 0.75 }));
  eq(checkCrop("tabelog", 1600, 1200, initialCrop("tabelog", 1600, 1200)), "");
  eq(checkCrop("tabelog", 1600, 1200, { x: 0.5, y: 0, w: 0.75, h: 1 }).includes("外"), true);
  eq(checkCrop("tabelog", 1600, 1200, { x: 0, y: 0, w: 1, h: 1 }).includes("形"), true);
  eq(checkCrop("tabelog", 1600, 1200, { x: "0", y: 0, w: 1, h: 1 }) !== "", true);
  eq(outSize("tabelog", 1600, 1200, initialCrop("tabelog", 1600, 1200)), { w: 1000, h: 1000 });
  eq(outSize("gnavi", 800, 600, initialCrop("gnavi", 800, 600)), { w: 600, h: 600 });
  eq(["tabelog", "gnavi"].map((m) => cropNote(m, 700, 525, initialCrop(m, 700, 525)).level), ["warn", "warn"]); // 出す大きさの6割より小さい
  eq(["tabelog", "gnavi", "hotpepper"].map((m) => cropNote(m, 800, 600, initialCrop(m, 800, 600)).level), ["", "warn", "warn"]);
  eq(cropNote("tabelog", 500, 300, initialCrop("tabelog", 500, 300)).level, "bad");
  eq(cropNote("gnavi", 1600, 1200, initialCrop("gnavi", 1600, 1200)).level, "");
  const p = (n: number, width = 1600) => ({ id: n, width, height: 1200, crops: n === 1 ? { tabelog: { x: 0, y: 0, w: 0.75, h: 1, enabled: false } } : {} });
  const xs = [p(1), p(2, 300), ...Array.from({ length: 12 }, (_, i) => p(i + 3))];
  eq([photosFor("tabelog", xs).map((v: any) => v.photo.id), photosFor("gnavi", xs).length, PHOTO.tabelog.confirmed], [[3], 10, false]);
});
Deno.test("写真: 入れる・並べる・説明・消す。JPEG でない・大きすぎる data は断る", async () => {
  const { sb, t, admin, id } = await world();
  const add = (data: string, width: number, height: number) => handle(sb, admin, { action: "photo_add", courseId: id, data, width, height });
  const list = async () => (await handle(sb, admin, { action: "photo_list", courseId: id })).photos;
  await rejects(() => add("data:image/png;base64,iVBORw0KGgo=", 1, 1), 400);
  await rejects(() => add("data:image/jpeg;base64," + btoa("not a jpeg at all"), 1, 1), 400);
  await rejects(() => add(jpeg(3000, 2000), 3000, 2000), 400);
  await rejects(() => add(jpeg(1600, 1200), 100, 100), 400);
  await rejects(() => add(jpeg(1600, 1200, 5 * 1024 * 1024), 1600, 1200), 400);
  eq(t._files ?? [], []);
  const a = (await add(jpeg(1600, 1200), 1600, 1200)).id, b = (await add(jpeg(800, 600), 800, 600)).id;
  eq([t._files[0].bucket, /^\d{4}-\d{2}\/[0-9a-f-]{36}\.jpg$/.test(t._files[0].path), t.crs_photos[0].course_family_id], ["gbp-media", true, id]);
  await handle(sb, admin, { action: "photo_sort", courseId: id, ids: [b, a] });
  await rejects(() => handle(sb, admin, { action: "photo_sort", courseId: id, ids: [b, b] }), 409);
  await handle(sb, admin, { action: "photo_caption", photoId: a, caption: "焼き鳥" });
  await rejects(() => handle(sb, admin, { action: "photo_caption", photoId: a, caption: "あ".repeat(31) }), 400);
  eq((await list()).map((p: any) => [p.id, p.caption]), [[b, ""], [a, "焼き鳥"]]);
  await handle(sb, admin, { action: "photo_delete", photoId: b });
  eq([(await list()).map((p: any) => p.id), t.crs_photos.length, t._files.length], [[a], 2, 2]);
  await rejects(() => handle(sb, admin, { action: "photo_caption", photoId: b, caption: "x" }), 403);
});
Deno.test("写真: 切り抜きの保存は、比・大きさ・容量が合うときだけ。使わないの切り替え", async () => {
  const { sb, t, admin, id } = await world();
  const photoId = (await handle(sb, admin, { action: "photo_add", courseId: id, data: jpeg(1600, 1200), width: 1600, height: 1200 })).id;
  const crop = initialCrop("tabelog", 1600, 1200);
  const save = (over: Record<string, unknown>) => handle(sb, admin, { action: "photo_crop_save", photoId, media: "tabelog", ...crop, data: jpeg(1000, 1000), ...over });
  await rejects(() => save({ data: jpeg(1000, 750) }), 400); // 比が違う
  await rejects(() => save({ data: jpeg(1200, 1200) }), 400); // 大きさが違う
  await rejects(() => save({ data: "data:image/jpeg;base64," + btoa("GIF89a......") }), 400);
  await rejects(() => save({ data: jpeg(1000, 1000, 600 * 1024) }), 400); // 食べログは500KBまで
  await rejects(() => save({ x: 0.5 }), 400); // 枠の外
  await rejects(() => save({ x: 0, y: 0, w: 0.15, h: 0.2, data: jpeg(240, 240) }), 400); // 小さすぎる
  await rejects(() => save({ media: "other" }), 400);
  await save({});
  await handle(sb, admin, { action: "photo_crop_save", photoId, media: "tabelog", enabled: false });
  await handle(sb, admin, { action: "photo_crop_save", photoId, media: "gnavi", enabled: false });
  eq(t.crs_photo_crops.map((r: any) => [r.media, r.enabled, r.out_width ?? null]), [["tabelog", false, 1000], ["gnavi", false, null]]);
  const p = (await handle(sb, admin, { action: "photo_list", courseId: id })).photos[0];
  eq([p.crops.tabelog.outUrl.startsWith("https://example.supabase.co/storage/v1/object/public/gbp-media/"), p.crops.gnavi.outUrl], [true, null]);
});
Deno.test("写真: 店長は見るだけ。ほかの店の写真には触れない", async () => {
  const { sb, t, admin, tencho, id } = await world();
  const other = (await handle(sb, admin, { action: "save", course: { ...UME, store_id: S2, brand_id: B2 }, dishes: [] })).id;
  const add = (courseId: string) => handle(sb, admin, { action: "photo_add", courseId, data: jpeg(800, 600), width: 800, height: 600 });
  const mine = (await add(id)).id, theirs = (await add(other)).id;
  eq((await handle(sb, tencho, { action: "photo_list", courseId: id })).photos.map((p: any) => p.id), [mine]);
  await rejects(() => handle(sb, tencho, { action: "photo_list", courseId: other }), 403);
  for (const action of ["photo_add", "photo_sort", "photo_caption", "photo_delete", "photo_crop_save"]) await rejects(() => handle(sb, tencho, { action, courseId: id, photoId: mine }), 403);
  // 自分の法人でない店しか見られない人
  const outsider = { ...admin, storeIds: [S1] };
  for (const action of ["photo_caption", "photo_delete", "photo_crop_save"]) await rejects(() => handle(sb, outsider, { action, photoId: theirs, media: "gnavi", enabled: false }), 403);
  await rejects(() => handle(sb, outsider, { action: "photo_add", courseId: other, data: jpeg(8, 6), width: 8, height: 6 }), 403);
  await rejects(() => handle(sb, admin, { action: "photo_sort", courseId: id, ids: [theirs] }), 409);
  eq(t.crs_photos.map((p: any) => p.is_active), [true, true]);
});

Deno.test("媒体と同じ見え方: 写真は台帳が先、無ければ媒体の今の写真。題名・印・順番は媒体から", () => {
  const c: any = { id: "a", name: "梅コース", price_in: 5500, photo_url: null }, l: any = { media: "tabelog", media_course_id: "9" };
  const now = { listed: true, read_at: "t", fields: { title: "今の題名", __photo: "https://x.example/a.jpg", __order: "2", __badges: "おすすめ|人気No.1", __tags: "掲載中" } };
  const a = cardOf("tabelog", c, [], null, l, now, []);
  eq([a.title, a.photo, a.nowPhoto, a.order, a.badges, a.tags, a.no], ["今の題名", null, "https://x.example/a.jpg", 2, ["おすすめ", "人気No.1"], ["掲載中"], "9"]);
  const p = { id: "p", url: "https://x.example/own.jpg", width: 1600, height: 1200, caption: "", crops: { tabelog: { x: 0, y: 0, w: 0.75, h: 1, enabled: true, outUrl: "https://x.example/cut.jpg" } } };
  eq([cardOf("tabelog", c, [], null, l, now, [p]).photo, cardOf("gnavi", c, [], null, null, null, [p]).photo], ["https://x.example/cut.jpg", "https://x.example/own.jpg"]);
  const b = cardOf("tabelog", c, [], null, l, { listed: true, fields: { __photo: "javascript:1", __order: "x" } }, []);
  eq([b.nowPhoto, b.order, b.title.includes("梅コース")], [null, null, true]);
});

// ---- 第6段: 並べ替え・まとめて反映 ----
async function sortWorld() {
  const w = await pushWorld(), { sb, t, admin, fields } = w;
  const TAKE = (await handle(sb, admin, { action: "save", course: { ...UME, name: "竹コース", status: "active", sort_order: 5 }, dishes: DISHES })).id as string;
  await handle(sb, admin, { action: "mark_published", id: TAKE, media: "tabelog", sig: (await handle(sb, admin, { action: "preview", id: TAKE, media: "tabelog" })).sig, mediaCourseId: "777" });
  const LOCAL = (await handle(sb, admin, { action: "save", course: { ...UME, name: "台帳だけ", sort_order: 0 }, dishes: DISHES })).id as string;
  Object.assign(fields, { __order: "0" });
  t.crs_media_current[0].fields = fields;
  t.crs_media_current.push({ account_id: ACC, media_course_id: "777", fields: { ...fields, title: "竹", __order: "1" }, listed: true, read_at: "2026-12-24T00:00:00Z" },
    { account_id: ACC, media_course_id: "888", fields: { ...fields, title: "掲載していない", __order: "2" }, listed: false, read_at: "2026-12-24T00:00:00Z" });
  const orderNo = (id: string) => t.crs_courses.find((k) => k.id === id).sort_order;
  return { ...w, TAKE, LOCAL, orderNo };
}
Deno.test("並べ替え: 今の順で返す。違う順・足りない番号は断る。台帳の順もそろえる", async () => {
  const { sb, t, admin, tencho, id, TAKE, LOCAL, orderNo } = await sortWorld();
  Deno.env.set("TABELOG_PUSH", "on");
  const g = await handle(sb, admin, { action: "sort_get", accountId: ACC });
  eq([g.reason, g.pushReady, g.rows.map((r: any) => [r.no, r.courseId])], [null, true, [[NO, id], ["777", TAKE]]]);
  const req = (x: any) => handle(sb, admin, { action: "sort_request", accountId: ACC, ids: ["777", NO], expected: [NO, "777"], same: true, ...x });
  await rejects(() => handle(sb, tencho, { action: "sort_request", accountId: ACC }), 403);
  await rejects(() => req({ expected: ["777", NO] }), 409);
  await rejects(() => req({ ids: ["777"] }), 400);
  await rejects(() => req({ ids: ["777", "888"] }), 400);
  await rejects(() => req({ ids: [NO, "777"] }), 400);
  const version = t.crs_courses.find((k) => k.id === TAKE).version;
  const { jobId } = await req({});
  const job = t.crs_push_jobs.find((j) => j.id === jobId);
  eq([job.kind, job.changes, job.expected, job.course_id ?? null], ["sort", { order: ["777", NO] }, { order: [NO, "777"] }, null]);
  eq([orderNo(TAKE), orderNo(id), orderNo(LOCAL), t.crs_courses.find((k) => k.id === TAKE).version], [1, 2, 3, version]);
  await rejects(() => req({}), 400); // 並べ替えは1つずつ
  delete t.crs_media_current[0].fields.__order;
  eq((await handle(sb, admin, { action: "sort_get", accountId: ACC })).reason, "先に読み直してください");
  Deno.env.delete("TABELOG_PUSH");
  eq((await msgOf(() => req({}))).includes("準備中"), true);
});

Deno.test("進み具合: 並べ替えを頼んだ直後から新しい順で見せ、失敗したら元の順に戻す", async () => {
  const { sb, t, admin, id, TAKE } = await sortWorld();
  Deno.env.set("TABELOG_PUSH", "on");
  const order = async () => {
    const l = await handle(sb, admin, { action: "list" });
    return [id, TAKE].map((k) => l.courses.find((c: any) => c.id === k).cards.tabelog.order);
  };
  const before = await order();
  const { jobId } = await handle(sb, admin, { action: "sort_request", accountId: ACC, ids: ["777", NO], expected: [NO, "777"], same: false });
  eq(await order(), [before[1], before[0]]);
  eq((await handle(sb, admin, { action: "sort_get", accountId: ACC })).rows.map((r: any) => r.no), ["777", NO]);
  const storeId = t.crs_media_accounts.find((a) => a.id === ACC).store_id;
  const g = await handle(sb, admin, { action: "jobs_get", storeId });
  eq(g.jobs.map((j: any) => [j.id, j.kind, j.status, j.storeId, j.media]), [[jobId, "sort", "queued", storeId, "tabelog"]]);
  Object.assign(t.crs_push_jobs.find((j) => j.id === jobId), { status: "failed", finished_at: new Date().toISOString(), error_kind: "other" });
  eq(await order(), before);
  await rejects(() => handle(sb, admin, { action: "jobs_get", storeId: "よその店" }), 403);
  Deno.env.delete("TABELOG_PUSH");
});
Deno.test("台帳の並び順だけを保存: 時期違いは同じ番号。ほかの店のコースは断る", async () => {
  const { sb, t, admin, tencho, id, TAKE, LOCAL, orderNo } = await sortWorld();
  const other = (await handle(sb, admin, { action: "save", course: { ...UME, store_id: S2, brand_id: B2 }, dishes: [] })).id;
  t.crs_courses.push({ ...t.crs_courses.find((k) => k.id === TAKE), id: U(50), apply_from: "2099-01-01" });
  await rejects(() => handle(sb, tencho, { action: "sort_save", storeId: S1, ids: [TAKE] }), 403);
  await rejects(() => handle(sb, admin, { action: "sort_save", storeId: S1, ids: [TAKE, other] }), 403);
  await handle(sb, admin, { action: "sort_save", storeId: S1, ids: [LOCAL, TAKE, id] });
  eq([orderNo(LOCAL), orderNo(TAKE), orderNo(U(50)), orderNo(id)], [1, 2, 2, 3]);
  eq(t.crs_push_jobs ?? [], []);
});
Deno.test("まとめて反映: 違う物だけを返し、1件の失敗で止まらない。違う sig・ほかの店・店長は断る", async () => {
  const { sb, t, admin, tencho, id, TAKE, LOCAL } = await sortWorld();
  Deno.env.set("TABELOG_PUSH", "on");
  t.crs_media_current[1].fields = { ...t.crs_media_current[1].fields, description: "古い" };
  const g = await handle(sb, admin, { action: "bulk_get", storeId: S1, media: "tabelog" });
  eq(g.rows.map((r: any) => r.courseId).sort(), [id, TAKE].sort());
  eq(g.skipped.map((r: any) => r.courseId), []); // 下書きは対象外
  for (const action of ["bulk_get", "bulk_push"]) await rejects(() => handle(sb, tencho, { action, storeId: S1, media: "tabelog", items: [] }), 403);
  await rejects(() => handle(sb, admin, { action: "bulk_get", storeId: U(99), media: "tabelog" }), 403);
  const other = (await handle(sb, admin, { action: "save", course: { ...UME, store_id: S2, brand_id: B2 }, dishes: [] })).id;
  const item = (courseId: string, extra: any = {}) => {
    const r = g.rows.find((x: any) => x.courseId === courseId) ?? g.rows[0], d = r.diffs.filter((x: any) => x.writable);
    return { courseId, keys: d.map((x: any) => x.key), expected: Object.fromEntries(d.map((x: any) => [x.key, x.current])), sig: r.sig, ...extra };
  };
  const r = await handle(sb, admin, { action: "bulk_push", storeId: S1, media: "tabelog", items: [item(id, { sig: "古い" }), item(other), item(LOCAL), item(TAKE)] });
  eq(r.results.map((x: any) => !!x.jobId), [false, false, false, true]);
  eq(t.crs_push_jobs.map((j) => [j.kind, j.course_id]), [["update", TAKE]]);
  eq((await handle(sb, admin, { action: "bulk_push", storeId: S1, media: "tabelog", items: [item(id)] })).results.map((x: any) => !!x.jobId), [true]); // 別のコースは同時に順番待ちできる
  // このコースの比べる画面は、ほかのコースの仕事に引きずられない
  eq((await handle(sb, admin, { action: "current_get", id, media: "tabelog" })).job.courseId, id);
  eq((await handle(sb, admin, { action: "current_get", id: TAKE, media: "tabelog" })).job.courseId, TAKE);
  await rejects(() => handle(sb, admin, { action: "bulk_push", storeId: S1, media: "tabelog", items: Array(31).fill(item(id)) }), 400);
  Deno.env.delete("TABELOG_PUSH");
});

// ---- 第7段: コースの写真を食べログに入れる ----
Deno.test("写真を入れる: 1枚目の切り抜きだけ。上げた番号があれば使い、入ったら sent", async () => {
  const { sb, t, admin, tencho, id, fields } = await pushWorld();
  const url = (h: string) => `https://tblg.k-img.com/restaurant/images/Rvw/1/320x320_square_${h.repeat(32)}.jpg`;
  t.crs_media_current[0].fields = { ...fields, __photo: url("a") };
  const photoId = (await handle(sb, admin, { action: "photo_add", courseId: id, data: jpeg(1600, 1200), width: 1600, height: 1200 })).id;
  const push = (x: any = {}) => handle(sb, admin, { action: "photo_push", courseId: id, media: "tabelog", photoId, expected: url("a"), ...x });
  const state = async () => (await handle(sb, admin, { action: "photo_list", courseId: id })).push;
  eq(await state(), {}); // スイッチが無ければ、画面にも出さない
  await rejects(() => push(), 400);
  Deno.env.set("TABELOG_PUSH", "on");
  eq(await state(), { tabelog: { can: true, sent: false, seen: url("a") } });
  await rejects(() => push(), 400); // 切り抜きがまだ
  await handle(sb, admin, { action: "photo_crop_save", photoId, media: "tabelog", ...initialCrop("tabelog", 1600, 1200), data: jpeg(1000, 1000) });
  await rejects(() => push({ expected: url("c") }), 409);
  await rejects(() => push({ photoId: crypto.randomUUID() }), 409);
  await rejects(() => push({ media: "gnavi" }), 400);
  await rejects(() => handle(sb, tencho, { action: "photo_push", courseId: id, media: "tabelog", photoId, expected: url("a") }), 403);
  const crop = t.crs_photo_crops[0], { jobId } = await push(), job = t.crs_push_jobs.find((j) => j.id === jobId);
  eq([job.kind, job.course_id, job.media_course_id, job.changes, job.expected], ["photo", id, NO, { photo: { id: photoId, path: crop.out_path, url: crop.out_url } }, { photo: url("a") }]);
  await rejects(() => push(), 400); // 同じコースは1つずつ
  // 途中で失敗 → 番号が残る → 次は上げ直さない
  Object.assign(job, { status: "failed", finished_at: new Date().toISOString(), error_kind: "unknown" });
  t.crs_media_photos = [{ account_id: ACC, path: crop.out_path, photo_id: photoId, image_id: "99", url: null }];
  eq((await state()).tabelog.sent, false);
  const second = (await push()).jobId, job2 = t.crs_push_jobs.find((j) => j.id === second);
  eq(job2.changes.image_id, "99");
  // 入った
  Object.assign(job2, { status: "done", finished_at: new Date().toISOString(), result: { verified: true, image_id: "99", photo: url("b") } });
  t.crs_media_photos[0].url = url("b"); t.crs_media_current[0].fields.__photo = url("b");
  eq((await state()).tabelog, { can: true, sent: true, seen: url("b") });
  await rejects(() => push({ expected: url("b") }), 400);
  const g = await handle(sb, admin, { action: "jobs_get", storeId: S1 });
  eq(g.jobs.filter((j: any) => j.id === second).map((j: any) => [j.kind, j.verified]), [["photo", true]]);
  eq(t.crs_media_listings.filter((l: any) => l.course_id === id).length, 1); // 文の「入れた」記録は変えない
  Deno.env.delete("TABELOG_PUSH");
});

// ---- 第10段: 媒体で直接変わったこと・写真もまとめて ----
Deno.test("媒体で直接直された所: 記録の後に読んだ値だけを見る。元の内容に入れる・その媒体だけに入れる・出さないにする", async () => {
  const { sb, t, admin, tencho, id, fields } = await pushWorld();
  const row = t.crs_media_current[0], L = () => t.crs_media_listings.find((l) => l.course_id === id);
  const course = () => t.crs_courses.find((k) => k.id === id), later = "2099-01-01T00:00:00Z";
  await handle(sb, admin, { action: "mark_published", id, media: "tabelog", mediaCourseId: NO, sig: (await handle(sb, admin, { action: "preview", id, media: "tabelog" })).sig });
  const same = fieldsOf({ ...UME }, DISHES, DRINK_ROW);
  const out = async () => (await handle(sb, admin, { action: "list" })).outside[S1] ?? [];
  Object.assign(row, { fields: { ...same, description: "直した説明", real_price: "9999", content: "まったく違う中身" }, listed: true, read_at: "2000-01-01T00:00:00Z" });
  eq(await out(), []); // 入れる前に読んだ値では、何も言わない
  row.read_at = later;
  const o = (await out())[0];
  eq([o.kind, o.items.map((i: any) => [i.key, i.base]).sort()], ["changed", [["content", false], ["description", true], ["real_price", true]]]);
  eq((await handle(sb, tencho, { action: "list" })).outside, {});
  const go = (x: any, who = admin) => handle(sb, who, { action: "outside_apply", id, media: "tabelog", ...x });
  await rejects(() => go({ mode: "base", keys: ["description"], expected: { description: "直した説明" } }, tencho), 403);
  await rejects(() => go({ mode: "base", keys: ["description"], expected: { description: "見ていた値と違う" } }), 409);
  await rejects(() => go({ mode: "stop" }), 409);
  await go({ mode: "base", keys: ["description", "content"], expected: { description: "直した説明", content: "まったく違う中身" } });
  eq([course().description, L().overrides.description, L().overrides.content], ["直した説明", undefined, "まったく違う中身"]);
  await go({ mode: "media", keys: ["real_price"], expected: { real_price: "9999" } });
  eq([course().price_in, L().overrides.real_price], [UME.price_in, "9999"]);
  eq(await out(), []);
  eq((await handle(sb, admin, { action: "current_get", id, media: "tabelog" })).items.filter((i: any) => i.differs), []);
  // 台帳に無いコース → 知らせない
  t.crs_media_current.push({ account_id: ACC, media_course_id: "888", fields: { ...same, title: "新しいコース" }, listed: true, read_at: later });
  eq((await out()).map((x: any) => [x.kind, x.rows]), [["unknown", [{ no: "888", title: "新しいコース" }]]]);
  await rejects(() => handle(sb, tencho, { action: "unknown_hide", accountId: ACC, nos: ["888"] }), 403);
  await handle(sb, admin, { action: "unknown_hide", accountId: ACC, nos: ["888"] });
  eq(await out(), []);
  // 掲載が止まった・無くなった → 出さない設定にする → まだ載っていたら知らせる
  row.listed = false;
  eq((await out())[0].kind, "stopped");
  t.crs_media_current.splice(0, 1);
  eq((await out())[0].kind, "gone");
  await go({ mode: "stop" });
  eq([L().enabled, L().published_snapshot, await out()], [false, null, []]);
  t.crs_media_current.push({ ...row, listed: true });
  eq((await out())[0].kind, "back");
  void fields;
});
Deno.test("まとめて反映: 写真も一緒に入れる。文に違いが無くても、写真だけで出る。自動の読み取りは進み具合に出さない", async () => {
  const { sb, t, admin, id, fields } = await pushWorld();
  Deno.env.set("TABELOG_PUSH", "on");
  t.crs_media_current[0].fields = { ...fieldsOf({ ...UME }, DISHES, DRINK_ROW), __photo: "https://tblg.k-img.com/a.jpg" };
  const photoId = (await handle(sb, admin, { action: "photo_add", courseId: id, data: jpeg(1600, 1200), width: 1600, height: 1200 })).id;
  const get = async () => (await handle(sb, admin, { action: "bulk_get", storeId: S1, media: "tabelog" })).rows.find((r: any) => r.courseId === id);
  const r = await get();
  eq([r.photoPush.photo.id, r.photoPush.saved, r.photoPush.seen, r.photoJob], [photoId, false, "https://tblg.k-img.com/a.jpg", null]);
  const push = (x: any) => handle(sb, admin, { action: "bulk_push", storeId: S1, media: "tabelog", items: [{ courseId: id, keys: [], sig: r.sig, expected: {}, photo: { photoId, expected: r.photoPush.seen }, ...x }] });
  const ng = (await push({})).results[0];
  eq([!!ng.photoError, ng.photoJobId, ng.error], [true, undefined, undefined]); // 切り抜きがまだ
  await handle(sb, admin, { action: "photo_crop_save", photoId, media: "tabelog", ...initialCrop("tabelog", 1600, 1200), data: jpeg(1000, 1000) });
  const ok = (await push({})).results[0], g = await get();
  eq([!!ok.photoJobId, ok.jobId, g.photoPush, g.photoJob.id], [true, undefined, null, ok.photoJobId]);
  t.crs_push_jobs.push({ id: U(70), account_id: ACC, kind: "read", status: "queued", created_by: null, created_at: "2099-01-01T00:00:00Z" });
  eq((await handle(sb, admin, { action: "jobs_get", storeId: S1 })).jobs.map((j: any) => j.kind), ["photo"]);
  void fields;
  Deno.env.delete("TABELOG_PUSH");
});

Deno.test("ホットペッパー: 読んだ値を台帳の形にして、違う欄だけを出す。期間・ネット予約は書かない", () => {
  const f: any = { courseName: "忘年会に◎【参鶏湯と旬魚＜竹コース＞】2H飲み放題付全2品", courseCopy: "説明", coursePrice: "6050", courseItemQty: "2", courseMenuDetail: "◆季節の前菜\n◆参鶏湯", courseCondition: "※注意",
    freeDrinkCatch: "", freeDrink01_kind: "【ビール】", freeDrink01_body: "黒ラベル", netReserveCheck: "on", receiptStart: "", receiptEnd: "2026-12-31", keepMinutes: "120", minNumber: "2", maxNumber: "" };
  const ops: any = MEDIA_OPS.hotpepper, p: any = ops.parse(f, true, []);
  eq([p.course.name, p.course.price_in, p.course.stay_minutes, p.course.ends_on, p.course.net_reservation, p.dishes.map((d: any) => d.name), p.drink.minutes, p.drink.body], ["竹コース", 6050, 120, "2026-12-31", true, ["季節の前菜", "参鶏湯"], 120, "【ビール】\n黒ラベル"]);
  const now = ops.values(f, true), xs = preview("hotpepper", { ...p.course, price_in: 6600 }, p.dishes, p.drink, null) as any[];
  eq(xs.filter((i) => i.key in now && ["coursePrice", "courseCopy", "courseItemQty", "freeDrink01_body", "keepMinutes", "netReserveCheck"].includes(i.key) && i.value !== now[i.key]).map((i) => i.key), ["coursePrice"]);
  eq(["coursePrice", "freeDrink20_body", "receiptEnd", "netReserveCheck", "keepMinutes"].map(ops.writable), [true, true, false, false, false]);
});

Deno.test("写真を入れる: ぐるなび・ホットペッパーは、写真の番号で「入っている」が分かる。コースの番号が d03 でもよい", async () => {
  const held = HOLD.hotpepper; delete HOLD.hotpepper;
  eq(["https://rimage.gnst.jp/nocache/rest/img/x/s_0n7n.jpg", "https://rimage.gnst.jp/rest/img/x/t_0n7n.png?t=1", "https://imgfp.hotp.jp/IMGH/59/59/P051905959/P051905959_480.jpg", ""].map(photoHash), ["0n7n", "0n7n", "P051905959", ""]);
  const { sb, t, admin, id, fields } = await pushWorld(), A = crypto.randomUUID(), HP = (n: string) => `https://imgfp.hotp.jp/IMGH/1/2/P${n}/P${n}_480.jpg`;
  Deno.env.set("HOTPEPPER_PUSH", "on");
  t.crs_media_accounts.push({ ...t.crs_media_accounts[0], id: A, media: "hotpepper", ext_id: "J000000001" });
  t.crs_media_listings.push({ course_id: id, media: "hotpepper", media_course_id: "d03", enabled: true, overrides: {} });
  t.crs_media_current.push({ ...t.crs_media_current[0], account_id: A, media_course_id: "d03", fields: { ...fields, __photo: HP("000000001") } });
  const photoId = (await handle(sb, admin, { action: "photo_add", courseId: id, data: jpeg(1600, 1200), width: 1600, height: 1200 })).id;
  await handle(sb, admin, { action: "photo_crop_save", photoId, media: "hotpepper", ...initialCrop("hotpepper", 1600, 1200), data: jpeg(1200, 1200) });
  await rejects(() => handle(sb, admin, { action: "photo_push", courseId: id, media: "hotpepper", photoId, expected: HP("000000001") }), 400); // 写真のスイッチがまだ
  Deno.env.set("HOTPEPPER_PHOTO_PUSH", "on");
  const { jobId } = await handle(sb, admin, { action: "photo_push", courseId: id, media: "hotpepper", photoId, expected: HP("000000001") });
  const job = t.crs_push_jobs.find((j: any) => j.id === jobId);
  eq([job.kind, job.media_course_id, job.account_id], ["photo", "d03", A]);
  t.crs_media_photos = [{ account_id: A, path: job.changes.photo.path, photo_id: photoId, image_id: "P000000002", url: null }];
  const sent = async () => (await handle(sb, admin, { action: "photo_list", courseId: id })).push.hotpepper.sent;
  eq(await sent(), false);
  t.crs_media_current.at(-1).fields.__photo = HP("000000002");
  eq(await sent(), true);
  Deno.env.delete("HOTPEPPER_PUSH"); Deno.env.delete("HOTPEPPER_PHOTO_PUSH");
  HOLD.hotpepper = held;
});

const RETTY = {
  course_name: "忘年会に◎【定番コース+3時間飲み放題付き】栗豚の出汁しゃぶ+お刺身3種含む8品/5000円", price: "5000", original_price: "6000", appeal_point: "説明", notes: "※注意\n",
  contents: "このコースが選ばれる理由\n・【お刺身】も\n・食べ応え\n・満足感\n\n1. 季節の前菜\n◎旬の味覚。\n\n2. お刺身3種盛り合わせ\n◎旬の鮮魚。\n\n3. 〆のおうどん\n\n＜飲み放題内容＞\n【麦酒】\n■中生ジョッキ",
  reserve_minimum_time: "3", persons_min: "", persons_max: "", all_you_can_drink: "on", all_you_can_drink__label: "あり", web_entry: "off", web_entry__label: "ネット予約不可 （お店ページ上に表示するのみ）", publish_from: "2026-12-01", publish_to: "",
};
Deno.test("Retty: 番号の付いた料理と、その説明を分ける。飲み放題だけのコースは料理0品。書ける欄は6つだけ", () => {
  const R = MEDIA_OPS.retty, p = R.parse(RETTY, true, []);
  eq([p.course.name, p.course.price_in, p.course.list_price_in, p.course.stay_minutes, p.course.net_reservation, p.course.starts_on, p.course.caution], ["定番コース", 5000, 6000, 180, false, "2026-12-01", "※注意"]);
  eq(p.dishes, [{ name: "季節の前菜", note: "旬の味覚。" }, { name: "お刺身3種盛り合わせ", note: "旬の鮮魚。" }, { name: "〆のおうどん", note: "" }]);
  eq([p.drink!.minutes, p.drink!.body], [180, "【麦酒】\n■中生ジョッキ"]);
  const o = mediaOverrides("retty", p.course, p.dishes, p.drink, RETTY, true), now: any = R.values(RETTY, true);
  eq(preview("retty", p.course, p.dishes, p.drink, { overrides: o })!.filter((i: any) => i.key in now && !sameText(i.value, now[i.key])), []);
  const n = R.parse({ ...RETTY, course_name: "【120分】単品飲み放題◆当日OK♪", contents: "■別途お通し代金+1人2品オーダー制になります。\n\n【飲み放題内容】\n【麦酒】\n■中生" }, true, []);
  eq([n.course.name, n.dishes, n.drink!.minutes, n.drink!.body], ["単品飲み放題", [], 120, "【麦酒】\n■中生"]);
  eq([Object.keys(RETTY).filter((k) => R.writable(k)).sort().join(), countChars("retty", "あ\nab")], ["appeal_point,contents,course_name,notes,original_price,price", 5]);
});
Deno.test("媒体の未記録は、看板ごとに数える（同じお店の、出していない看板には出さない）", () => {
  const c = (id: string, brand_id: string) => ({ id, store_id: "s", brand_id, name: id, status: "active", price_in: 1000, sort_order: 0 });
  const ls: any = { a: [{ course_id: "a", media: "retty", media_course_id: "1", published_at: "2026-12-25", published_snapshot: {} }] };
  const v = listView([c("a", "b1"), c("b", "b1"), c("z", "b2")], { dishesOf: () => [], drinkOf: () => null, listingsOf: (id: string) => ls[id] ?? [], brandsOf: () => [], logs: [], nowOf: () => null, photosOf: () => [] } as any, "2026-12-25");
  eq(v.courses.map((x: any) => x.need.filter((m: string) => m === "retty").length), [1, 1, 0]);
  eq((v.todos as any).s.map((x: any) => x.courseId), ["a", "b"]);
});
Deno.test("登録の表: 1つの ID で2つのお店の別の看板が見えるとき、見つかった看板にだけ出す（Retty）", () => {
  const st = (id: string, name: string, bs: string[]) => ({ id, name, brands: bs.map((b) => ({ id: id + b, name: b })) });
  const stores = [st("s1", "鶏武者 新横浜", ["匠味", "鶏武者"]), st("s2", "黒霧屋 新横浜", ["彩", "うお蔵", "黒霧屋"])], k = { id: "k", media: "retty", service: "Retty", storeIds: ["s1", "s2"], idHint: "to…", ready: true };
  const see = (d: any) => loginBoard({ stores, unused: [], ...d }).units.map((u: any) => { const c = u.cells.find((x: any) => x.media === "retty"); return `${u.brandName}:${c.state}${c.guess ? "?" : ""}`; });
  eq(see({ logins: [], info: { items: [k] } }), ["匠味:none", "鶏武者:ready?", "彩:none", "うお蔵:none", "黒霧屋:ready?"]);
  const shop = (extId: string, storeId: string, brandId: string, on: boolean) => ({ extId, name: extId, elsewhere: false, account: on ? { storeId, brandId } : null, suggest: on ? null : { storeId, brandId } });
  const l = (on: boolean) => ({ id: "l", media: "retty", credentialId: "k", service: "Retty", storeIds: ["s1", "s2"], status: "ok", job: null, shops: [shop("1", "s1", "s1匠味", on), shop("2", "s2", "s2うお蔵", on)] });
  eq(see({ logins: [l(false)], info: { items: [] } }), ["匠味:found", "鶏武者:none", "彩:none", "うお蔵:found", "黒霧屋:none"]);
  eq(see({ logins: [l(true)], info: { items: [] } }), ["匠味:connected", "鶏武者:none", "彩:none", "うお蔵:connected", "黒霧屋:none"]);
});

Deno.test("載せている媒体: つながり・ID・広告費の記録から決める。人が決めた物が先", () => {
  const stores = [{ id: "s", brands: [{ id: "a", name: "黒霧屋" }, { id: "b", name: "うお蔵" }] }], none = { marks: [], accounts: [], creds: [], spend: [] };
  const see = (d: any, m = "retty") => mediaUse(stores, { ...none, ...d }).filter((u: any) => u.media === m).map((u: any) => u.state + (u.by ? ":" + u.by : ""));
  eq(see({}), ["off:guess", "off:guess"]);
  // 看板の書いていない広告費は、つないだ看板があれば、その看板の物とみる
  eq(see({ spend: [{ storeId: "s", media: "retty" }], accounts: [{ storeId: "s", brandId: "b", media: "retty", read: true, listed: 6 }] }), ["off:guess", "on"]);
  eq(see({ spend: [{ storeId: "s", media: "retty" }] }), ["wait:cost", "wait:cost"]);
  eq(see({ spend: [{ storeId: "s", media: "retty", brandId: "a" }], marks: [{ storeId: "s", brandId: "a", media: "retty", used: false }, { storeId: "s", brandId: "b", media: "retty", used: true }] }), ["off:person", "wait:person"]);
  // つないであれば、前に「載せていない」と決めてあっても載せている
  eq(see({ accounts: [{ storeId: "s", brandId: "a", media: "retty", read: true, listed: 3 }], marks: [{ storeId: "s", brandId: "a", media: "retty", used: false }] }), ["on", "off:guess"]);
  eq(see({ accounts: [{ storeId: "s", brandId: "a", media: "retty", read: true, listed: 0 }], creds: [{ storeId: "s", brandId: "b", media: "retty" }] }), ["zero", "wait:id"]);
});
Deno.test("載せている媒体: もうつないだ ID は、同じお店のほかの看板の手がかりにしない", async () => {
  const { sb, t, admin } = await world(), B3 = U(33);
  t.shukyaku_brands = [...t.shukyaku_brands, { id: B3, store_id: S1, name: "匠味" }];
  t.info_ = [{ id: "c1", corp: CORP, media: "retty", service: "Retty（鳥一代）", login: "xx-1", password: "x", stores: [S1] }];
  const see = async () => (await handle(sb, admin, { action: "list" })).uses.filter((u: any) => u.storeId === S1 && u.media === "retty").map((u: any) => u.state);
  eq(await see(), ["wait", "off"]);
  t.crs_media_logins = [{ id: "l1", corporation_id: CORP, media: "retty", info_credential_id: "c1", is_active: true }];
  t.crs_media_accounts = [{ id: "a1", login_id: "l1", media: "retty", store_id: S1, brand_id: B3, ext_id: "9", is_active: true, label: "" }];
  t.crs_media_current = [{ account_id: "a1", media_course_id: "1", listed: true, fields: {}, read_at: "2026-12-25" }];
  eq(await see(), ["off", "on"]);
});
Deno.test("業務委託のお店とセントラルキッチンは、一覧・媒体の表・ログインの表に出さず、操作も断る", async () => {
  const { sb, t, admin } = await world();
  t.stores.find((s) => s.id === S2).seisan_target = true;
  t.stores.push({ id: U(44), name: "キッチン", is_active: true, corporation_id: CORP, location_type: "central_kitchen" });
  const c = await callerOf(sb, ADMIN), d = await handle(sb, c, { action: "list" });
  eq([d.stores.map((s: any) => s.id), [...new Set(d.uses.map((u: any) => u.storeId))]], [[S1], [S1]]);
  eq((await handle(sb, c, { action: "login_list" })).stores.map((s: any) => s.id), [S1]);
  await rejects(() => handle(sb, c, { action: "media_unused", storeId: S2, brandId: B2, media: "retty", unused: true }), 403);
  eq((await handle(sb, admin, { action: "list" })).admin, true);
});
Deno.test("まとめて結ぶ: 値段の合う方に結ぶ・2本目と料理の無い物は入れない・先の媒体で作る物に次の媒体を結ぶ", () => {
  const row = (no: string, name: string, price: number, dishes: string[], listed = true) => ({ no, listed, title: name, done: false, p: { course: { name, price_in: price, list_price_in: null, caution: "" }, dishes: dishes.map((name) => ({ name })) } });
  const led = (id: string, name: string, price_in: number) => ({ id, name, price_in, list_price_in: null, caution: "", dishes: [{ name: "参鶏湯" }] });
  const [u] = linkPlan([{ key: "k", ledger: [led("m", "松コース", 6600), led("t", "竹コース", 6050)], accounts: [
    { id: "R", media: "retty", taken: [], rows: [row("9", "桜コース", 5000, ["刺身"])] },
    { id: "G", media: "gnavi", taken: ["t"], rows: [row("1", "松コース", 7700, ["参鶏湯"]), row("2", "松コース", 6600, ["参鶏湯"]), row("3", "席のみ予約", 0, []), row("4", "桜コース", 5000, ["刺身"]), row("5", "梅コース", 5500, ["鍋"]), row("6", "単品飲み放題", 2000, ["ビール"]), row("7", "竹コース", 6050, ["参鶏湯"])] },
  ] }]);
  eq(u.accounts.map((a: any) => a.id), ["G", "R"]);
  eq(u.accounts[0].rows.map((r: any) => `${r.no}${r.kind}${r.to ?? ""}`), ["1twin", "2linkm", "3nofood", "4new", "5new", "6nofood", "7twin"]);
  eq(u.accounts[1].rows.map((r: any) => [r.kind, r.to]), [["link", "new:G:4"]]);
  eq(u.accounts[0].rows.filter((r: any) => r.kind === "new").map((r: any) => r.off), [[], ["retty"]]);
});
Deno.test("飾りだけの【】の後ろから、コースの名前を取り出す", () => {
  const name = (title: string) => (parseTabelog as any)({ title, real_price: "5000", content: "", description: "" }, true, []).course.name;
  eq(["【忘年会に◎3時間飲み放題付】黒コース◆もつ鍋など7品", "【忘年会に◎】【光月コース】もつ鍋", "【梅コース】キジ焼き丼"].map(name), ["黒コース", "光月コース", "梅コース"]);
});

Deno.test("作業: 日にちの予約で全部直る物は「自動で入る」。1か所でも残れば人の作業。期間で自分から終わる物は取り下げに出さない", () => {
  const c = (id: string, o: any = {}) => ({ id, store_id: "s", brand_id: "b", name: id, status: "active", price_in: 1000, sort_order: 0, description: "1月の文", caution: "", ...o });
  const now = (k: any, was: any) => Object.fromEntries(preview("gnavi", k, [], null, null)!.map((i: any) => [i.key, was[i.key] ?? i.value]));
  const n = c("n", { apply_from: "2027-01-01" }), old = c("old", { apply_to: "2026-12-31" }), gone = c("gone", { apply_to: "2026-12-20" });
  const ls: any = {
    n: { course_id: "n", media: "gnavi", media_course_id: "1", published_at: "x", published_snapshot: now(n, { COURSE_EXP: "12月の文", NOTICE05: "残す" }), overrides: { NOTICE05: "残す" } },
    gone: { course_id: "gone", media: "gnavi", media_course_id: "2", published_at: "x", published_snapshot: { ...now(gone, {}), periodEnd: "2026-12-20" } },
  };
  const see = (changes: any) => { const v = listView([n, gone], { dishesOf: () => [], drinkOf: () => null, listingsOf: (id: string) => ls[id] ? [ls[id]] : [], brandsOf: () => [], logs: [], nowOf: () => null, photosOf: () => [], planOf: (_m: string, k: any) => k.id === "n" ? { run_on: "2027-01-01", changes } : null } as any, "2026-12-25") as any;
    return [v.todos.s.map((t: any) => `${t.courseId} ${t.kind} ${t.due}`), v.courses[0].need]; };
  eq(see({ COURSE_EXP: "1月の文" }), [["n auto 2027-01-01"], []]);
  eq(see({ COURSE_EXP: "ほかの文" }), [["n change 2027-01-01"], ["gnavi"]]);
  eq([autoOn([], { changes: {} } as any), autoOn([{ key: "a", value: "", changed: true }], null as any), old.id], [null, null, "old"]);
});
Deno.test("コースではない物: 席のみ・デザートプレート・飲み放題だけ。料理のある食べ飲み放題はコース", () => {
  eq(["【席のみ予約】2名様～", "お祝いに最適なデザートプレート♪", "【2時間飲み放題】47都道府県日本酒〈全110種類〉", "忘年会に◎【単品飲み放題】◆当日利用OK"].map(notCourse), [true, true, true, true]);
  eq(["【梅コース】120分飲み放題付", "【二次会食べ飲み放題】2時間", "【王道もつ鍋+焼き鳥】2H飲み放題付全8品", "お刺身5種盛り+3時間飲み放題"].map(notCourse), [false, false, false, false]);
});

// ---- 1つの画面で直す（2026-12-28）----
const soon = (n: number) => new Date(Date.now() + 9 * 36e5 + n * 864e5).toISOString().slice(0, 10);
async function editWorld() {
  const w = await sortWorld(), { sb, t, admin, id } = w, on = soon(5);
  Deno.env.set("TABELOG_PUSH", "on");
  const now = t.crs_courses.find((k) => k.id === id);
  const { ids: [next] } = await handle(sb, admin, { action: "terms_add", start: on, items: [{ course_id: id, version: now.version, mode: "next", prefix: "宴会に◎" }] });
  const n = t.crs_courses.find((k) => k.id === next); n.prefix = "宴会に◎";
  const open = async (x = id) => {
    const g = await handle(sb, admin, { action: "get", id: x }), e = await handle(sb, admin, { action: "edit_get", id: x });
    const over = Object.fromEntries(["tabelog", "gnavi", "hotpepper", "retty"].map((m) => [m, g.listings.find((l: any) => l.media === m)?.overrides ?? {}]));
    return { course: g.course, dishes: g.dishes, over, e };
  };
  const cur = t.crs_media_current.find((r) => r.media_course_id === NO);
  return { ...w, on, next, open, cur };
}
const media = (was: any, x: any = {}) => ({ was, overrides: was, enabled: true, title_prefix: "", extra_text: "", ...x });
const itemsAfter = (o: any, course: any, over: any) => Object.fromEntries(preview("tabelog", course, o.dishes, null, { overrides: over })!.map((i: any) => [i.key, i.value]));

Deno.test("1つの画面: 統一と媒体だけの内容を1回で保存し、入れる仕事を作る。店長・古い内容・見ていない文は断る", async () => {
  const { sb, t, admin, tencho, id, open } = await editWorld(), o = await open();
  eq([o.e.media.tabelog.no, o.e.media.tabelog.reason, o.e.media.hotpepper.no], [NO, null, null]);
  const course = { ...o.course, price_in: 5800 }, over = { ...o.over.tabelog, description: "食べログだけの説明" };
  const v = itemsAfter(o, course, over), raw = o.e.media.tabelog.raw, keys = ["real_price", "description"];
  const go = (x: any = {}) => handle(sb, admin, { action: "save_all", course, dishes: o.dishes, media: { tabelog: media(o.over.tabelog, { overrides: over }) }, push: { tabelog: { keys, values: v, expected: raw } }, ...x });
  await rejects(() => handle(sb, tencho, { action: "save_all", course, dishes: o.dishes }), 403);
  await rejects(() => go({ push: { tabelog: { keys, values: { ...v, real_price: "1" }, expected: raw } } }), 409);
  await rejects(() => go({ media: { tabelog: media({ x: "1" }) } }), 409);
  await rejects(() => go({ media: { tabelog: media(o.over.tabelog, { overrides: { nashi: "x" } }) } }), 400);
  eq(t.crs_courses.find((k) => k.id === id).price_in, o.course.price_in); // 断ったときは、何も変わらない
  const r = await go();
  eq([r.jobs.length, r.jobs[0].media, !!r.jobs[0].jobId], [1, "tabelog", true]);
  const job = t.crs_push_jobs.find((j) => j.id === r.jobs[0].jobId);
  eq(job.changes, { real_price: "5800", description: "食べログだけの説明" });
  eq(t.crs_media_listings.find((l) => l.course_id === id && l.media === "tabelog").overrides.description, "食べログだけの説明");
  await rejects(() => go(), 409); // 古い版
  Deno.env.delete("TABELOG_PUSH");
});

Deno.test("1つの画面: 今の内容の直しは、次の内容の同じだった所にも入る。予定も一緒に直る", async () => {
  const { sb, t, admin, id, next, open, on, cur } = await editWorld(), o = await open();
  const plan = { id: U(70), run_on: on, account_id: ACC, course_id: next, media_course_id: NO, kind: "update", queued_at: null, changes: { title: "宴会の題", precaution: "" }, expected: { title: cur.fields.title, precaution: cur.fields.precaution } };
  (t.crs_scheduled_changes ??= []).push(structuredClone(plan));
  const course = { ...o.course, price_in: 5800, caution: "新しい注意" }, v = itemsAfter(o, course, o.over.tabelog);
  // 保存だけ: 媒体の仕事は作らず、予定に値段が足される
  const r = await handle(sb, admin, { action: "save_all", course, dishes: o.dishes, media: {} });
  const n = t.crs_courses.find((k) => k.id === next);
  eq([r.jobs, n.price_in, n.caution, n.prefix, r.carried.from, r.carried.ng], [[], 5800, "新しい注意", "宴会に◎", on, false]);
  const p = () => t.crs_scheduled_changes.find((x) => x.id === plan.id);
  eq([p().changes.real_price, p().expected.real_price, p().changes.precaution], ["5800", String(cur.fields.real_price), "新しい注意"]);
  // 今日入れる: 1月にも同じ値の欄は、予定から外れる（題名は違うので残る）
  const o2 = await open();
  const r2 = await handle(sb, admin, { action: "save_all", course: o2.course, dishes: o2.dishes, media: {}, push: { tabelog: { keys: ["real_price", "precaution"], values: v, expected: o2.e.media.tabelog.raw } } });
  eq([!!r2.jobs[0].jobId, Object.keys(p().changes)], [true, ["title"]]);
  // 予定をやめると、その日に入れる分も消える
  t.crs_publish_log = [];
  await handle(sb, admin, { action: "term_cancel", id: next });
  eq([t.crs_scheduled_changes.length, t.crs_courses.some((k) => k.id === id)], [0, true]);
  Deno.env.delete("TABELOG_PUSH");
});

Deno.test("1つの画面: これからの内容は、頼んだ媒体だけ予定を作る。違う欄だけが入る", async () => {
  const { sb, t, admin, next, open, on } = await editWorld(), o = await open(next);
  const course = { ...o.course, price_in: 6200 };
  const a = await handle(sb, admin, { action: "save_all", course, dishes: o.dishes, media: {} });
  eq([a.plans, (t.crs_scheduled_changes ?? []).length], [[], 0]);
  const o2 = await open(next), b = await handle(sb, admin, { action: "save_all", course: o2.course, dishes: o2.dishes, media: {}, plan: ["tabelog"] });
  const row = t.crs_scheduled_changes[0];
  eq([b.plans, row.run_on, row.course_id, row.changes.real_price, Object.hasOwn(row.changes, "content")], [[{ media: "tabelog", on }], on, next, "6200", false]);
  // 始まる日を変えたら、予定の日も変わる
  const o3 = await open(next), later = soon(6);
  t.crs_courses.find((k) => k.id !== next && k.family_id === o3.course.family_id).apply_to = soon(5);
  await handle(sb, admin, { action: "save_all", course: { ...o3.course, apply_from: later }, dishes: o3.dishes, media: {} });
  eq(t.crs_scheduled_changes[0].run_on, later);
  Deno.env.delete("TABELOG_PUSH");
});

Deno.test("直しを写す: 値段・品数・料理は、媒体だけの文の中の同じ所にも入る。はっきりしないときは変えない", () => {
  const p = pricePairs({ price_in: 5500 }, { price_in: 5800 });
  eq(follow("【梅】全8品5000円(税込5500円)", "【梅】全8品税込5800円", "★宴会★梅 全8品 5,500円", p), "★宴会★梅 全8品 5,800円");
  eq(follow("【梅】5000円(税込5500円)", "【梅】税込5800円", "【梅】5000円(5500円)", p), null); // 税抜が書けない値段
  eq(follow("◆前菜\n◆参鶏湯\n◆甘味", "◆前菜\n◆水炊き\n◆甘味", "・前菜\n・参鶏湯\n・甘味"), "・前菜\n・水炊き\n・甘味");
  eq(follow("◆前菜\n◆参鶏湯", "◆前菜\n◆水炊き", "お料理は当日のお楽しみ"), null);
  const t0 = { course: { ...UME, prefix: "忘年会に◎", price_in: 5500 }, dishes: DISHES, drink: null }, t1 = { ...t0, course: { ...t0.course, price_in: 5800, min_people: 3 } };
  const f = followOver("gnavi", t0, t1, { COURSE_NAME: "ぐるなび特別 梅5500円", minPeople: "9" });
  eq([f.over, f.moved, f.stuck], [{ COURSE_NAME: "ぐるなび特別 梅5800円", minPeople: "9" }, ["COURSE_NAME"], ["minPeople"]]);
  const n = { course: { ...t0.course, prefix: "宴会に◎", price_in: 4980 }, dishes: DISHES, drink: null, over: { tabelog: { title: "宴会★梅4980円" } } };
  const c = carryOver({ ...t0, over: { tabelog: { title: "忘年会★梅5500円" } } }, { ...t1, over: { tabelog: { title: "忘年会★梅5800円" } } }, n, () => null);
  eq([c.course.price_in, c.course.min_people, (c.over as any).tabelog.title, c.left.includes("値段")], [4980, 3, "宴会★梅4980円", true]);
});

Deno.test("ホットペッパーは、公開の予約が入っている日まで入れない", () => {
  eq([holdOf("hotpepper", "2026-12-31"), holdOf("hotpepper", "2027-01-01"), holdOf("tabelog", "2026-12-31")], ["2027-01-01", null, null]);
});
Deno.test("媒体の今の値と同じままの欄では、止めない。ぐるなびの説明の150字は、おすすめなので止めない", () => {
  const long = "あ".repeat(200), c: any = { name: "見本", description: long, price_in: null, headline: "", prefix: "" };
  const items = preview("gnavi", c, [], null, null)!;
  if (items.find((i: any) => i.key === "COURSE_EXP").problems.length) throw new Error("150字で止まった");
  const all = blockers(items);
  if (!all.length) throw new Error("値段が空なのに止まらない");
  const now = Object.fromEntries(items.map((i: any) => [i.key, i.value]));
  if (blockers(items, now).length) throw new Error("今と同じなのに止まった");
  if (!blockers(items, null).length) throw new Error("今の値が無いときは、全部見る");
});

// ---- お客様に出す・下げる（2026-12-29）----
Deno.test("出す・下げる: 押せるのは社長・本部。違う内容のまま出さない・最後の1つは下げない・並べ替えの途中は待つ", async () => {
  const { sb, t, admin, tencho, id } = await sortWorld();
  const go = (on: unknown, who = admin, x: any = {}) => handle(sb, who, { action: "show_request", id, media: "tabelog", on, ...x });
  const has = async (f: () => Promise<any>, w: string) => { const m = await msgOf(f); eq([m.includes(w), m], [true, m]); };
  Deno.env.set("TABELOG_PUSH", "on");
  const was = [...SHOW];
  try {
    SHOW.splice(0, SHOW.length);
    await has(() => go(false), "準備中"); // 使える媒体に入っていなければ、押せない
    SHOW.push("tabelog");
    await rejects(() => go(false, tencho), 403);
    await rejects(() => go("x"), 400);
    await has(() => go(true), "もう食べログに出ています");
    await has(() => go(false, admin, { media: "hotpepper" }), "準備中");
    const a = await go(false), j = t.crs_push_jobs.find((k) => k.id === a.jobId);
    eq([j.kind, j.media_course_id, j.course_id, j.changes, j.expected], ["show", NO, id, { on: false }, {}]);
    await rejects(() => go(false), 400); // 二重に頼まない
    const sort = () => handle(sb, admin, { action: "sort_request", accountId: ACC, ids: ["777", NO], expected: [NO, "777"], same: false });
    await has(sort, "出す・下げる途中");
    const g = await handle(sb, admin, { action: "edit_get", id });
    eq([g.media.tabelog.canShow, g.media.tabelog.job.kind, g.media.tabelog.job.on, g.media.gnavi.canShow], [true, "show", false, false]);
    const cur = t.crs_media_current.find((r) => r.media_course_id === NO), other = t.crs_media_current.find((r) => r.media_course_id === "777");
    Object.assign(j, { status: "done", result: { verified: true, listed: false }, finished_at: new Date().toISOString() });
    cur.listed = false;
    // 残っている内容が違う間は出せない。そろえば出せて、媒体の今の値を「入れた内容」に使う
    const s = await handle(sb, admin, { action: "current_get", id, media: "tabelog" });
    for (const i of s.items.filter((i: any) => i.writable && i.differs)) cur.fields[i.key] = String(i.ledger);
    const price = cur.fields.real_price;
    cur.fields.real_price = "1";
    await has(() => go(true), "違います");
    const li = t.crs_media_listings.find((l) => l.course_id === id && l.media === "tabelog");
    li.enabled = false; // 下げたあとは「出さない」設定。それでも、そろっていれば出せる
    await has(() => go(true), "印を付けて");
    cur.fields.real_price = price;
    const b = await go(true), k = t.crs_push_jobs.find((z) => z.id === b.jobId);
    eq([k.changes, k.expected.snapshot.real_price, k.expected.snapshot.select_display_status], [{ on: true }, price, "掲載する"]);
    k.status = "cancelled";
    Object.assign(cur, { listed: true });
    other.listed = false;
    await has(() => go(false), "これ1つだけ");
    other.listed = true;
    await sort();
    await has(() => go(false), "並び順を変えている");
  } finally {
    SHOW.splice(0, SHOW.length, ...was);
    Deno.env.delete("TABELOG_PUSH");
  }
});
