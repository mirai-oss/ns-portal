// コース管理の操作の中身（2026-12-24）。index.ts から呼ぶ（テストできるように分けてある）。
// 権限: 見る＝店長（自分の店）・本部・社長（自分の法人）／変える＝本部・社長だけ。判定はすべてここ（サーバー）で行う。
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb, sha256Hex, storesWithCorp, type StoreCorp } from "../_shared/gbp.ts";
import { blockers, MEDIA, preview, snapshotOf, stateOf, allWarnings } from "./formats.ts";

const isUuid = (v: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v ?? ""));
const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("crs db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
// 監査には、本文を入れない
const audit = (sb: Sb, user: string, action: string, detail: Record<string, unknown> = {}) => sb.from("gbp_audit").insert({ user_id: user, action, detail });
const adminOnly = (c: Caller) => { if (!c.admin) throw new GbpError(403, "コースを変えられるのは、社長・本部だけです"); };
const nowIso = () => new Date().toISOString();
const today = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10); // 日本の今日
const conflict = () => new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");

const TEXT: [string, string, number][] = [["name", "コース名", 60], ["headline", "目玉", 100], ["prefix", "季節の言葉", 60], ["description", "説明", 2000],
  ["dishes_note", "料理のあとの文", 1000], ["top_note", "料理の前の文", 1000], ["caution", "注意事項", 1000], ["question", "予約時の質問", 500], ["match_word", "予約と合わせる言葉", 60]];
const COLS = [...TEXT.map((x) => x[0]), "brand_id", "price_in", "list_price_in", "drink_plan_id", "stay_minutes", "min_people", "max_people", "net_reservation", "photo_url", "status", "starts_on", "ends_on", "sort_order"];

const str = (v: unknown, label: string, max: number) => {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").trim();
  if (s.length > max) bad(`${label}は${max}字までです`);
  return s;
};
const int = (v: unknown, label: string, min: number, max: number): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) bad(`${label}は${min}〜${max}の数字にしてください`);
  return n;
};
const day = (v: unknown, label: string): string | null => {
  if (!v) return null;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) bad(`${label}の日付が正しくありません`);
  return s;
};
const mediaBase = () => `${(Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "")}/storage/v1/object/public/gbp-media/`;
export function okPhoto(url: string): boolean { // 自分のところの gbp-media の写真だけ
  const base = mediaBase();
  return url.startsWith(base) && /^\d{4}-\d{2}\/[0-9a-f-]{36}\.(jpg|png)$/.test(url.slice(base.length));
}

// ---- 読み込み ----
type Ctx = { stores: StoreCorp[]; brands: any[] };
// brands は、自分の法人の全店の分（点検で、ほかの店の場所の言葉を見るため。画面には自分の店の分だけ返す）
async function context(sb: Sb, c: Caller): Promise<Ctx> {
  const stores = await storesWithCorp(sb);
  const ids = stores.filter((s) => c.storeIds.includes(s.id) || (s.corporationId && c.corpIds.includes(s.corporationId))).map((s) => s.id);
  const brands = ids.length ? ck(await sb.from("shukyaku_brands").select("id,store_id,name,customer_area,review_menu,is_active").in("store_id", ids)) as any[] : [];
  return { stores, brands };
}
const corpOf = (x: Ctx, storeId: string) => x.stores.find((s) => s.id === storeId)?.corporationId ?? null;
const brandsOfCorp = (x: Ctx, storeId: string) => { const corp = corpOf(x, storeId); return x.brands.filter((b) => b.store_id === storeId || (corp && corpOf(x, b.store_id) === corp)); };
async function needCourse(sb: Sb, c: Caller, id: unknown): Promise<any> {
  const x: any = isUuid(id) ? ck(await sb.from("crs_courses").select("*").eq("id", id as string).maybeSingle()) : null;
  if (!x || !c.storeIds.includes(x.store_id)) throw new GbpError(403, "このコースは操作できません");
  return x;
}
async function partsOf(sb: Sb, course: any) {
  const [ds, ls, dr] = await Promise.all([
    sb.from("crs_dishes").select("seq,name,note,offset_minutes,station").eq("course_id", course.id).order("seq"),
    sb.from("crs_media_listings").select("*").eq("course_id", course.id),
    course.drink_plan_id ? sb.from("crs_drink_plans").select("*").eq("id", course.drink_plan_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
  ]);
  return { dishes: ck(ds) as any[], listings: ck(ls) as any[], drink: ck(dr) as any };
}
const warnsOf = (x: Ctx, course: any, dishes: any[], listings: any[]) =>
  allWarnings(course, dishes, listings, brandsOfCorp(x, course.store_id), today());

function needMedia(m: unknown): string {
  const k = String(m ?? "");
  if (!Object.hasOwn(MEDIA, k)) bad("この媒体は準備中です");
  return k;
}
async function sheet(sb: Sb, course: any, media: string) {
  const p = await partsOf(sb, course), listing = p.listings.find((l) => l.media === media) ?? null;
  const items = preview(media, course, p.dishes, p.drink, listing)!;
  return { ...p, listing, items, sig: await sha256Hex(JSON.stringify(snapshotOf(items))) };
}
async function saveListing(sb: Sb, courseId: string, media: string, listing: any, row: Record<string, unknown>) {
  if (listing) ck(await sb.from("crs_media_listings").update(row).eq("id", listing.id));
  else ck(await sb.from("crs_media_listings").insert({ course_id: courseId, media, overrides: {}, ...row }));
}

// ---- 保存 ----
async function courseRow(sb: Sb, x: Ctx, storeId: string, input: any): Promise<Record<string, any>> {
  const r: Record<string, any> = {};
  for (const [k, label, max] of TEXT) r[k] = str(input[k], label, max);
  if (!r.name) bad("コース名を入れてください");
  r.price_in = int(input.price_in, "値段", 0, 1_000_000);
  r.list_price_in = int(input.list_price_in, "割引前の値段", 0, 1_000_000);
  r.stay_minutes = int(input.stay_minutes, "滞在時間", 60, 210);
  if (r.stay_minutes !== null && r.stay_minutes % 30) bad("滞在時間は30分きざみです");
  r.min_people = int(input.min_people, "最少の人数", 1, 500);
  r.max_people = int(input.max_people, "最多の人数", 1, 500);
  if (r.min_people && r.max_people && r.min_people > r.max_people) bad("最少の人数が、最多の人数より多くなっています");
  r.sort_order = int(input.sort_order, "並び順", 0, 100000) ?? 0;
  r.net_reservation = !!input.net_reservation;
  r.status = ["draft", "active", "ended"].includes(input.status) ? input.status : "draft";
  r.starts_on = day(input.starts_on, "掲載の始まり");
  r.ends_on = day(input.ends_on, "掲載の終わり");
  if (r.starts_on && r.ends_on && r.starts_on > r.ends_on) bad("掲載の終わりが、始まりより前になっています");
  r.photo_url = input.photo_url ? String(input.photo_url) : null;
  if (r.photo_url && !okPhoto(r.photo_url)) bad("写真をもう一度選んでください");
  r.brand_id = input.brand_id || null;
  if (r.brand_id && !x.brands.some((b) => b.id === r.brand_id && b.store_id === storeId)) bad("看板を選び直してください");
  r.drink_plan_id = input.drink_plan_id || null;
  if (r.drink_plan_id) {
    const d: any = isUuid(r.drink_plan_id) ? ck(await sb.from("crs_drink_plans").select("corporation_id").eq("id", r.drink_plan_id).maybeSingle()) : null;
    if (!d || d.corporation_id !== corpOf(x, storeId)) bad("飲み放題を選び直してください");
  }
  return r;
}
function dishRows(list: unknown): any[] {
  if (!Array.isArray(list)) bad("料理の一覧が正しくありません");
  if ((list as any[]).length > 60) bad("料理は60品までです");
  return (list as any[]).map((d) => ({
    name: str(d?.name, "料理の名前", 100) || bad("名前が空の料理があります"),
    note: str(d?.note, "料理の一言", 200),
    offset_minutes: int(d?.offset_minutes, "出す時間（分後）", 0, 600),
    station: str(d?.station, "担当の場所", 30) || null,
  }));
}
async function rpcSave(sb: Sb, c: Caller, p: Record<string, unknown>): Promise<string> {
  const id = ck(await sb.rpc("crs_course_save", { p, p_user: c.id })) as string;
  if (id === "conflict") throw conflict();
  return id;
}

export async function handle(sb: Sb, c: Caller, b: any): Promise<any> {
  switch (b.action) {
    case "list": {
      if (b.storeId && !c.storeIds.includes(b.storeId)) throw new GbpError(403, "このお店は見られません");
      const x = await context(sb, c);
      const stores = x.stores.filter((s) => s.active && c.storeIds.includes(s.id));
      const ids = b.storeId ? [b.storeId] : stores.map((s) => s.id);
      const all = c.storeIds.length ? ck(await sb.from("crs_courses").select("*").in("store_id", c.storeIds).order("sort_order").order("created_at")) as any[] : [];
      const courses = all.filter((k) => ids.includes(k.store_id));
      const cids = courses.map((k) => k.id);
      const [ds, ls] = cids.length ? await Promise.all([
        sb.from("crs_dishes").select("course_id,seq,name,note").in("course_id", cids).order("seq").limit(10000),
        sb.from("crs_media_listings").select("*").in("course_id", cids),
      ]) : [{ data: [], error: null }, { data: [], error: null }];
      const dishes = ck(ds) as any[], listings = ck(ls) as any[];
      const drinks = c.corpIds.length ? ck(await sb.from("crs_drink_plans").select("*").in("corporation_id", c.corpIds).order("sort_order").order("name")) as any[] : [];
      const storeName = new Map(x.stores.map((s) => [s.id, s.name]));
      return {
        admin: c.admin,
        stores: stores.map((s) => ({ id: s.id, name: s.name, corporationId: s.corporationId, brands: x.brands.filter((br) => br.store_id === s.id && br.is_active !== false).map((br) => ({ id: br.id, name: br.name })) })),
        drinks: drinks.map((d) => ({ ...d, courses: all.filter((k) => k.drink_plan_id === d.id).map((k) => ({ id: k.id, name: k.name, storeName: storeName.get(k.store_id) ?? "" })) })),
        courses: courses.map((k) => {
          const d = dishes.filter((z) => z.course_id === k.id), l = listings.filter((z) => z.course_id === k.id);
          const drink = drinks.find((z) => z.id === k.drink_plan_id) ?? null;
          return {
            id: k.id, store_id: k.store_id, name: k.name, headline: k.headline, price_in: k.price_in, status: k.status, dishCount: d.length,
            media: Object.fromEntries(Object.keys(MEDIA).map((m) => [m, stateOf(m, k, d, drink, l.find((z) => z.media === m))])),
            warnings: warnsOf(x, k, d, l).length,
          };
        }),
      };
    }
    case "get": {
      const course = await needCourse(sb, c, b.id), x = await context(sb, c), p = await partsOf(sb, course);
      return {
        course, dishes: p.dishes, warnings: warnsOf(x, course, p.dishes, p.listings),
        listings: p.listings.map((l) => ({ media: l.media, media_course_id: l.media_course_id, published_at: l.published_at })),
      };
    }
    case "save": {
      adminOnly(c);
      const input = b.course ?? {}, x = await context(sb, c);
      const old = input.id ? await needCourse(sb, c, input.id) : null;
      const storeId = old ? old.store_id : String(input.store_id ?? "");
      if (!c.storeIds.includes(storeId)) throw new GbpError(403, "このお店は操作できません");
      const row = await courseRow(sb, x, storeId, input);
      const id = await rpcSave(sb, c, { ...row, id: old?.id ?? null, version: old ? Number(input.version) : null, store_id: storeId, dishes: dishRows(b.dishes) });
      await audit(sb, c.id, "crs_save", { course_id: id, store_id: storeId, new: !old });
      return { id };
    }
    case "copy": {
      adminOnly(c);
      const src = await needCourse(sb, c, b.id), x = await context(sb, c), p = await partsOf(sb, src);
      const to = [...new Set((Array.isArray(b.storeIds) ? b.storeIds : []).map(String))] as string[];
      if (!to.length) bad("写す先のお店を選んでください");
      if (to.some((s) => !c.storeIds.includes(s))) throw new GbpError(403, "このお店は操作できません"); // 1つでもだめなら、どこにも写さない
      const srcBrand = x.brands.find((z) => z.id === src.brand_id)?.name;
      const ids: string[] = [];
      let drinkDropped = false;
      for (const storeId of to) {
        const sameCorp = !!p.drink && p.drink.corporation_id === corpOf(x, storeId);
        if (p.drink && !sameCorp) drinkDropped = true;
        const row = Object.fromEntries(COLS.map((k) => [k, src[k] ?? null]));
        const id = await rpcSave(sb, c, {
          ...row, id: null, version: null, store_id: storeId, status: "draft", dishes: p.dishes,
          brand_id: x.brands.find((z) => z.store_id === storeId && z.name === srcBrand)?.id ?? null,
          drink_plan_id: sameCorp ? src.drink_plan_id : null,
        });
        ids.push(id);
        await audit(sb, c.id, "crs_copy", { course_id: id, from: src.id, store_id: storeId });
      }
      return { ids, drinkDropped };
    }
    case "delete": {
      adminOnly(c);
      const k = await needCourse(sb, c, b.id);
      const msg = "消せるのは下書きだけです。使わなくなったコースは、状態を「終了」にしてください";
      if (k.status !== "draft") bad(msg);
      if (!(ck(await sb.from("crs_courses").delete().eq("id", k.id).eq("status", "draft").select("id")) as any[]).length) bad(msg);
      await audit(sb, c.id, "crs_delete", { course_id: k.id, store_id: k.store_id });
      return { ok: true };
    }
    case "drink_save": {
      adminOnly(c);
      const old: any = b.id ? (isUuid(b.id) ? ck(await sb.from("crs_drink_plans").select("*").eq("id", b.id).maybeSingle()) : null) : null;
      if (b.id && (!old || !c.corpIds.includes(old.corporation_id))) throw new GbpError(403, "この飲み放題は操作できません");
      const corporation_id = old ? old.corporation_id : String(b.corporationId ?? "");
      if (!c.corpIds.includes(corporation_id)) throw new GbpError(403, "この法人は操作できません");
      const row = {
        corporation_id, name: str(b.name, "名前", 60) || bad("飲み放題の名前を入れてください"),
        minutes: int(b.minutes, "時間（分）", 1, 600) ?? bad("時間（分）を入れてください"),
        last_order_minutes: int(b.lastOrderMinutes, "ラストオーダー（分）", 0, 600),
        body: str(b.body, "中身", 2000), sort_order: int(b.sortOrder, "並び順", 0, 100000) ?? 0,
        is_active: b.isActive !== false, updated_by: c.id, updated_at: nowIso(),
      };
      const saved: any = old
        ? ck(await sb.from("crs_drink_plans").update(row).eq("id", old.id).select("id").single())
        : ck(await sb.from("crs_drink_plans").insert(row).select("id").single());
      await audit(sb, c.id, "crs_drink_save", { drink_plan_id: saved.id, corporation_id });
      return { id: saved.id };
    }
    case "drink_delete": {
      adminOnly(c);
      const d: any = isUuid(b.id) ? ck(await sb.from("crs_drink_plans").select("id,corporation_id").eq("id", b.id).maybeSingle()) : null;
      if (!d || !c.corpIds.includes(d.corporation_id)) throw new GbpError(403, "この飲み放題は操作できません");
      const used = ck(await sb.from("crs_courses").select("id").eq("drink_plan_id", d.id)) as any[];
      if (used.length) bad(`${used.length}個のコースが使っているので、消せません。先にコースの飲み放題を変えてください`);
      ck(await sb.from("crs_drink_plans").delete().eq("id", d.id));
      await audit(sb, c.id, "crs_drink_delete", { drink_plan_id: d.id });
      return { ok: true };
    }
    case "preview": {
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media), x = await context(sb, c), s = await sheet(sb, course, media);
      return {
        items: s.items, sig: s.sig, mediaCourseId: s.listing?.media_course_id ?? null, publishedAt: s.listing?.published_at ?? null,
        state: stateOf(media, course, s.dishes, s.drink, s.listing), blockers: blockers(s.items), warnings: warnsOf(x, course, s.dishes, s.listings),
      };
    }
    case "override_set": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media), s = await sheet(sb, course, media);
      const key = String(b.key ?? "");
      if (key === "photo" || !s.items.some((i: any) => i.key === key && !i.fixed)) bad("この項目は変えられません");
      const overrides = { ...(s.listing?.overrides ?? {}) };
      if (b.value === null || b.value === undefined) delete overrides[key];
      else overrides[key] = str(b.value, "文", 5000);
      await saveListing(sb, course.id, media, s.listing, { overrides });
      await audit(sb, c.id, "crs_override_set", { course_id: course.id, media, key });
      return { ok: true };
    }
    case "mark_published": {
      adminOnly(c);
      const course = await needCourse(sb, c, b.id), media = needMedia(b.media), s = await sheet(sb, course, media);
      // 画面で見ていた内容と、いまの内容が同じときだけ記録する
      if (b.sig !== s.sig) throw conflict();
      const ng = blockers(s.items);
      if (ng.length) bad(ng.join("／"));
      const no = String(b.mediaCourseId ?? "").trim();
      if (no && !(media === "hotpepper" ? /^[A-Za-z0-9_-]{1,40}$/ : /^\d{1,20}$/).test(no)) bad("媒体の番号は、数字で入れてください");
      await saveListing(sb, course.id, media, s.listing, { published_snapshot: snapshotOf(s.items), published_at: nowIso(), published_by: c.id, ...(no ? { media_course_id: no } : {}) });
      await audit(sb, c.id, "crs_mark_published", { course_id: course.id, media });
      return { ok: true };
    }
  }
  throw new GbpError(400, "不明な操作です");
}
