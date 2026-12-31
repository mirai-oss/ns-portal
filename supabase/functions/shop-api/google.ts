// メニューの画面の Google（2026-12-31）。つながっているお店（gbp_locations が「つなぐ」・メニューを直せる）だけ。Google の許可が出るまでは、どのお店も出ない。
//   読んだメニューは shp_current（media = google）にしまう。直すときは、その場でもう一度読み、頼まれた品だけを変えて、丸ごと送り返す
// deno-lint-ignore-file no-explicit-any
import { Google, GbpError, type Sb } from "../_shared/gbp.ts";
import { applyMenu, diffOf, toList } from "../../../google-menu.js";

const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("mnu google db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
const urlOf = (l: any) => `https://mybusiness.googleapis.com/v4/${l.account_name}/${l.location_name}/foodMenus`;

// 看板 → Google のお店。1つの看板に2つ以上つながっているときは、どちらに入れるか決められないので出さない
export async function googleShops(sb: Sb, brandIds: string[]): Promise<Map<string, any>> {
  const rows = brandIds.length ? ck(await sb.from("gbp_locations").select("id,brand_id,connection_id,account_name,location_name").in("brand_id", brandIds).eq("enabled", true).eq("can_food_menu", true)) as any[] : [], out = new Map();
  for (const b of brandIds) { const xs = rows.filter((l) => l.brand_id === b); if (xs.length === 1) out.set(b, xs[0]); }
  return out;
}
const keep = async (sb: Sb, brandId: string, food: any) => { const at = new Date().toISOString(), menus = { at, list: toList(food) }; ck(await sb.from("shp_current").upsert({ brand_id: brandId, media: "google", fields: { menus }, read_at: at }, { onConflict: "brand_id,media" })); return menus; };

// 読んでしまう。1店がだめでも、ほかのお店と画面は止めない
export async function googleRead(sb: Sb, shops: Map<string, any>, g: Pick<Google, "call"> = new Google(sb)): Promise<Map<string, any>> {
  const out = new Map();
  await Promise.all([...shops].map(async ([b, l]) => { try { out.set(b, await keep(sb, b, await g.call(l.connection_id, urlOf(l)))); } catch (e) { console.error("mnu google read", (e as any)?.code ?? (e as Error)?.name); } }));
  return out;
}
// 直す。戻り値は、思ったとおりになっていない品の名前
export async function googlePush(sb: Sb, userId: string, brandId: string, l: any, ops: any[], g: Pick<Google, "call"> = new Google(sb)): Promise<string[]> {
  const was = await g.call(l.connection_id, urlOf(l)), { menus, moved } = applyMenu(was, ops);
  if (moved.length) { await keep(sb, brandId, was); throw new GbpError(409, `Googleの方で、先に内容が変わっていました（${moved.slice(0, 3).join("、")}${moved.length > 3 ? " など" : ""}）。何も変えていません。もう一度選んでください`, "conflict"); }
  // 前の内容を残してから送る（元に戻せるように）
  ck(await sb.from("gbp_audit").insert({ user_id: userId, action: "menu_save", location_id: l.id, detail: { before: was.menus ?? [], from: "menus" } }));
  await g.call(l.connection_id, `${urlOf(l)}?updateMask=menus`, { method: "PATCH", body: { name: `${l.account_name}/${l.location_name}/foodMenus`, menus } });
  const now = await g.call(l.connection_id, urlOf(l)); await keep(sb, brandId, now); return diffOf({ menus }, now);
}
