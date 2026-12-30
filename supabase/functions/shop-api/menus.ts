// 集客の「メニュー」（2026-12-30）。媒体に出ているメニューと、レジの値段を並べる。違う品は、画面で選んだ分だけ、媒体をレジの値段に直す（menuPush）。
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb } from "../_shared/gbp.ts";
import { fixOf, itemsOf, matchShop, MEDIA_NAMES } from "../../../menu-match.js";

// 値段を画面から直せる媒体。お店のパソコンの SHOP_MENU_WRITE と合わせる。止めるときは、両方から外す
export const PRICE: string[] = [];

const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("mnu db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };

// brands = 見てよい看板（core.ts で絞ってある）。corpOf = 店 → 法人
export async function menuList(sb: Sb, c: Caller, brands: any[], corpOf: (storeId: string) => string | null) {
  const ids = brands.map((b) => b.id), stores = [...new Set(brands.map((b) => b.store_id as string))], ms = Object.keys(MEDIA_NAMES);
  if (!ids.length) return { canEdit: c.admin, open: PRICE, shops: [], register: {}, links: [] };
  const [cur, acc, off, reg, links] = await Promise.all([
    sb.from("shp_current").select("brand_id,media,menus:fields->menus").in("brand_id", ids).in("media", ms), sb.from("crs_media_accounts").select("id,brand_id,media").in("brand_id", ids).in("media", ms).eq("is_active", true),
    sb.from("crs_media_unused").select("brand_id,media,used").in("brand_id", ids), sb.rpc("mnu_register", { p_stores: stores }), sb.from("mnu_links").select("store_id,name_key,pos_name").in("store_id", stores),
  ]).then((xs) => xs.map(ck)) as any[];
  // いちばん新しい「値段を直す」仕事（途中の物・この3日の物だけ画面に出す）
  const jobs = acc.length ? ck(await sb.from("crs_push_jobs").select("account_id,status,changes,result,error,error_kind,created_at,finished_at").eq("kind", "shop_menu").neq("status", "cancelled").in("account_id", acc.map((a: any) => a.id))
    .gte("created_at", new Date(Date.now() - 3 * 864e5).toISOString()).order("created_at", { ascending: false }).limit(60)) as any[] : [];
  const jobOf = (b: string, m: string) => {
    const j = jobs.find((j) => acc.some((a: any) => a.id === j.account_id && a.brand_id === b && a.media === m));
    if (!j) return null;
    const open = ["queued", "running"].includes(j.status), left = j.result?.differs ?? [];
    return { state: open ? "working" : j.status !== "done" ? "failed" : left.length ? "check" : "done", n: j.changes?.items?.length ?? 0, left, at: j.finished_at ?? j.created_at, why: j.status === "failed" ? j.error_kind === "changed" ? `${j.error}。何も変えていません。媒体を読み直してから、もう一度選んでください` : j.error || "うまくいきませんでした" : "" };
  };
  const shops = brands.map((b) => {
    const on = ms.filter((m) => acc.some((a: any) => a.brand_id === b.id && a.media === m) && !off.some((o: any) => o.brand_id === b.id && o.media === m && o.used === false));
    return { brandId: b.id, storeId: b.store_id, corporationId: corpOf(b.store_id), name: b.customer_name || b.name, media: Object.fromEntries(on.map((m) => [m, cur.find((x: any) => x.brand_id === b.id && x.media === m)?.menus ?? null])), jobs: Object.fromEntries(on.map((m) => [m, jobOf(b.id, m)])) };
  }).filter((s) => Object.keys(s.media).length);
  return { canEdit: c.admin, open: PRICE, shops, register: reg ?? {}, links };
}

// 画面で選んだ品の値段を、レジに合わせる。b.items = [{ id: 画面の行, to: 見ていたレジの値段, from: { 媒体: 見ていた媒体の値段 } }]。
// 何をいくらにするかは、ここでもう一度計算する（画面から来た値段は、見ていた物と同じかを確かめるためだけに使う）
export async function menuPush(sb: Sb, c: Caller, brand: any, b: any): Promise<string[]> {
  if (!c.admin) throw new GbpError(403, "媒体に入れられるのは、社長・本部だけです");
  const media = [...new Set(Array.isArray(b.media) ? b.media.map(String) : [])] as string[], want = Array.isArray(b.items) ? b.items : [];
  if (!media.length) bad("入れる媒体を選んでください");
  if (!want.length || want.length > 300) bad("直す品を選んでください");
  for (const m of media) if (!PRICE.includes(m)) bad(`${(MEDIA_NAMES as any)[m] ?? "この媒体"}の値段を画面から直すのは、まだ準備中です`);
  const now = await menuList(sb, c, [brand], () => null), shop = now.shops[0], moved = () => { throw new GbpError(409, "見ていた間に、値段が変わりました。もう一度選んでください", "conflict"); };
  if (!shop) return bad("このお店のメニューは、まだ読んでいません");
  const rows = matchShop(shop, (now.register as any)[shop.storeId] ?? [], now.links) as any[], picked = want.map((w: any) => {
    const r = rows.find((r) => r.id === w?.id), f = r ? fixOf(r) : null;
    if (!f || f.to !== w.to || media.some((m) => (r.prices[m] ?? null) !== (w.from?.[m] ?? null))) return moved();
    return r;
  });
  const acc = ck(await sb.from("crs_media_accounts").select("id,media").eq("brand_id", brand.id).eq("is_active", true).in("media", media)) as any[], names: string[] = [];
  for (const m of media) {
    const items = itemsOf(picked, m), a = acc.find((x) => x.media === m);
    if (!items.length) continue;
    if (!a || !(m in shop.media)) bad(`${(MEDIA_NAMES as any)[m]}と、まだつながっていません`);
    if (!ck(await sb.rpc("shp_menu_push", { p_account: a.id, p_items: items, p_user: c.id }))) throw new GbpError(409, `${(MEDIA_NAMES as any)[m]}には、いま入れている途中です。終わってから、もう一度押してください`);
    names.push((MEDIA_NAMES as any)[m]);
  }
  return names;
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
