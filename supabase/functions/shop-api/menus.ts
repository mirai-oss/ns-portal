// 集客の「メニュー」（2026-12-30）。媒体に出ているメニューと、レジの値段を並べる。媒体には何も入れない（見るだけ）。
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb } from "../_shared/gbp.ts";
import { MEDIA_NAMES } from "../../../menu-match.js";

const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("mnu db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };

// brands = 見てよい看板（core.ts で絞ってある）。corpOf = 店 → 法人
export async function menuList(sb: Sb, c: Caller, brands: any[], corpOf: (storeId: string) => string | null) {
  const ids = brands.map((b) => b.id), stores = [...new Set(brands.map((b) => b.store_id as string))], ms = Object.keys(MEDIA_NAMES);
  if (!ids.length) return { canEdit: c.admin, shops: [], register: {}, links: [] };
  const [cur, acc, off, reg, links] = await Promise.all([
    sb.from("shp_current").select("brand_id,media,menus:fields->menus").in("brand_id", ids).in("media", ms), sb.from("crs_media_accounts").select("brand_id,media").in("brand_id", ids).in("media", ms).eq("is_active", true),
    sb.from("crs_media_unused").select("brand_id,media,used").in("brand_id", ids), sb.rpc("mnu_register", { p_stores: stores }), sb.from("mnu_links").select("store_id,name_key,pos_name").in("store_id", stores),
  ]).then((xs) => xs.map(ck)) as any[];
  const shops = brands.map((b) => {
    const on = ms.filter((m) => acc.some((a: any) => a.brand_id === b.id && a.media === m) && !off.some((o: any) => o.brand_id === b.id && o.media === m && o.used === false));
    return { brandId: b.id, storeId: b.store_id, corporationId: corpOf(b.store_id), name: b.customer_name || b.name, media: Object.fromEntries(on.map((m) => [m, cur.find((x: any) => x.brand_id === b.id && x.media === m)?.menus ?? null])) };
  }).filter((s) => Object.keys(s.media).length);
  return { canEdit: c.admin, shops, register: reg ?? {}, links };
}

// 「同じ物」（pos = レジの商品名）・「レジに無い物」（pos = null）・取り消し（undo）を覚える
export async function menuLink(sb: Sb, c: Caller, brand: any, b: any) {
  if (!c.admin) throw new GbpError(403, "決められるのは、社長・本部だけです");
  const key = String(b.key ?? "");
  if (!key || key.length > 200) bad("料理の名前が正しくありません");
  if (b.undo === true) { ck(await sb.from("mnu_links").delete().eq("store_id", brand.store_id).eq("name_key", key)); return; }
  if (b.pos !== null && typeof b.pos !== "string") bad("レジの商品を選んでください");
  if (b.pos !== null) {
    const reg = ck(await sb.rpc("mnu_register", { p_stores: [brand.store_id] })) as any;
    if (!(reg?.[brand.store_id] ?? []).some((x: any) => x.n === b.pos)) bad("その商品は、このお店のレジにありません");
  }
  ck(await sb.from("mnu_links").upsert({ store_id: brand.store_id, name_key: key, pos_name: b.pos, updated_by: c.id, updated_at: new Date().toISOString() }, { onConflict: "store_id,name_key" }));
}
