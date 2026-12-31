// 集客の「メニュー」（2026-12-30・31）。レジ（ダイニー）の商品を正本にして、媒体に出ているメニューと比べる。
// 値段が違う・載っていない・レジに無い品を、画面で選んだ分だけ、媒体に入れる（menuPush）。
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb } from "../_shared/gbp.ts";
import { fixOf, goneOf, headsOf, LIMIT, matchShop, MEDIA_NAMES, missing, newMenu, opsOf, tidy, tooMany } from "../../../menu-match.js";
import { googlePush, googleRead, googleShops } from "./google.ts";

// 画面から直せる媒体。お店のパソコンの SHOP_MENU_WRITE と合わせる。止めるときは、両方から外す（Google は、お店のパソコンを使わずに、ここから直接入れる）
//   tabelog: 2026-12-31 に2店で試して開いた。retty: 同じ日に2店（匠味 新横浜・うお蔵）で試して開いた（公開の確認の窓は社長の了解済み）。google: 許可が出て、1店で試してから
export const PRICE: string[] = ["tabelog", "retty"];
const REG_JOB = "dinii-menu"; // お店のパソコンの、レジ（ダイニー）の商品を読む仕事。ポータルの「再実行」と同じ頼み口（import_run_requests）を使う
// 画面に出すのは、途中の物と、失敗した物だけ。30分たっても終わらない物は、止まったとみる
const regJob = (r: any) => !r ? null : ["pending", "running"].includes(r.status) ? Date.now() - new Date(r.requested_at).getTime() < 30 * 6e4 ? { state: "working", at: r.requested_at } : { state: "failed", at: r.requested_at } : r.status === "success" ? null : { state: "failed", at: r.finished_at ?? r.requested_at };
const GOOGLE_OLD = 20 * 36e5; // 画面を開いたとき、Google のメニューがこれより古ければ読み直す

const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("mnu db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };

// brands = 見てよい看板（core.ts で絞ってある）。corpOf = 店 → 法人
export async function menuList(sb: Sb, c: Caller, brands: any[], corpOf: (storeId: string) => string | null, fresh = false) {
  const ids = brands.map((b) => b.id), stores = [...new Set(brands.map((b) => b.store_id as string))], ms = Object.keys(MEDIA_NAMES);
  if (!ids.length) return { canEdit: c.admin, open: PRICE, shops: [], register: {}, regAt: {}, links: [], offs: [], changes: [], google: false };
  const [cur, acc, off, reg, links, offs, changes, req, gs] = await Promise.all([
    sb.from("shp_current").select("brand_id,media,menus:fields->menus").in("brand_id", ids).in("media", ms), sb.from("crs_media_accounts").select("id,brand_id,media").in("brand_id", ids).in("media", ms).eq("is_active", true),
    sb.from("crs_media_unused").select("brand_id,media,used").in("brand_id", ids), sb.rpc("mnu_master", { p_stores: stores }), sb.from("mnu_links").select("store_id,name_key,pos_name,keep").in("store_id", stores), sb.from("mnu_off").select("store_id,pos_key").in("store_id", stores),
    sb.from("mnu_pos_changes").select("store_id,item_id,what,name,kind,was,now,found_at").in("store_id", stores).gte("found_at", new Date(Date.now() - 60 * 864e5).toISOString()).order("found_at", { ascending: false }).limit(1000),
    sb.from("import_run_requests").select("status,requested_at,finished_at").eq("job", REG_JOB).gte("requested_at", new Date(Date.now() - 864e5).toISOString()).order("requested_at", { ascending: false }).limit(1),
    googleShops(sb, ids).then((data) => ({ data, error: null })),
  ] as any[]).then((xs) => xs.map(ck)) as any[];
  const old = (b: string) => { const at = cur.find((x: any) => x.brand_id === b && x.media === "google")?.menus?.at; return !at || Date.now() - new Date(at).getTime() > GOOGLE_OLD; };
  const read = fresh ? await googleRead(sb, new Map([...gs].filter(([b]: any) => old(b)))) : new Map();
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
    const on = ms.filter((m) => m === "google" ? gs.has(b.id) : acc.some((a: any) => a.brand_id === b.id && a.media === m) && !off.some((o: any) => o.brand_id === b.id && o.media === m && o.used === false));
    return { brandId: b.id, storeId: b.store_id, corporationId: corpOf(b.store_id), name: b.customer_name || b.name, media: Object.fromEntries(on.map((m) => [m, (m === "google" ? read.get(b.id) : null) ?? cur.find((x: any) => x.brand_id === b.id && x.media === m)?.menus ?? null])), jobs: Object.fromEntries(on.map((m) => [m, jobOf(b.id, m)])) };
  }).filter((s) => Object.keys(s.media).length);
  const of = (k: string) => Object.fromEntries(Object.entries(reg ?? {}).map(([id, x]: any) => [id, x[k]]));
  return { canEdit: c.admin, open: PRICE, shops, register: of("items"), regAt: of("at"), regJob: regJob(req[0]), links, offs, changes, google: gs.size > 0 };
}

// 画面で選んだ品を、媒体に入れる。
//   b.price = [{ id: 画面の行, to: 見ていたレジの値段, from: { 媒体: 見ていた媒体の値段 } }]／b.gone = [{ id }]（媒体から消す）
//   b.add = [{ key, to, name: 入れる名前, spot: { 媒体: { menu, head, isNew } } }]（媒体に足す）
// 何をどうするかは、ここでもう一度計算する（画面から来た値段は、見ていた物と同じかを確かめるためだけに使う）
export async function menuPush(sb: Sb, c: Caller, brand: any, b: any): Promise<{ pushed: string[]; warn: string }> {
  if (!c.admin) throw new GbpError(403, "媒体に入れられるのは、社長・本部だけです");
  const list = (v: any): any[] => Array.isArray(v) ? v : [], media = [...new Set(list(b.media).map(String))] as string[], want = { price: list(b.price), gone: list(b.gone), add: list(b.add) }, n = want.price.length + want.gone.length + want.add.length;
  if (!media.length) bad("入れる媒体を選んでください");
  if (!n || n > 300) bad("直す品を選んでください");
  const nm = (m: string) => (MEDIA_NAMES as any)[m] ?? "この媒体";
  for (const m of media) if (!PRICE.includes(m)) bad(`${nm(m)}のメニューを画面から直すのは、まだ準備中です`);
  const now = await menuList(sb, c, [brand], () => null), shop = now.shops[0] as any, moved = () => { throw new GbpError(409, "見ていた間に、内容が変わりました。もう一度選んでください", "conflict"); };
  if (!shop) return bad("このお店のメニューは、まだ読んでいません");
  const register = (now.register as any)[shop.storeId] ?? [], rows = matchShop(shop, register, now.links) as any[], miss = missing(shop, register, rows, now.offs) as any[];
  if (want.gone.length + want.add.length && !(Date.now() - new Date((now.regAt as any)[shop.storeId] ?? 0).getTime() < 3 * 864e5)) bad("レジの商品の一覧が3日以上読めていないので、足す・消すはできません");
  const pick = {
    price: want.price.map((w) => { const r = rows.find((r) => r.id === w?.id), f = r ? fixOf(r) : null; return !f || f.to !== w.to || media.some((m) => (r.prices[m] ?? null) !== (w.from?.[m] ?? null)) ? moved() : r; }),
    gone: want.gone.map((w) => { const r = rows.find((r) => r.id === w?.id); return r && goneOf(r) ? r : moved(); }),
    add: want.add.map((w) => {
      const x = miss.find((x) => x.key === w?.key), name = tidy(w?.name).replace(/\n/g, " "); if (!x || x.to !== w.to) return moved();
      if (!name) bad("足す品の名前を入れてください");
      const spot: any = {};
      for (const m of media.filter((m) => m in x.media)) {
        const s = w.spot?.[m], head = tidy(s?.head).replace(/\n/g, " "), L = (LIMIT as any)[m], heads = (headsOf(shop.media[m]) as any[]).filter((h) => h.kind === x.kind);
        const menu = newMenu(shop.media[m], m, x.kind);
        if (menu === null) bad(`${nm(m)}には、「${name}」を入れる所（${x.kind === "drink" ? "飲み物" : x.kind === "lunch" ? "ランチ" : "料理"}のメニュー）がまだありません。媒体の画面で作ってください`);
        if (name.length > L.name) bad(`「${name.slice(0, 20)}…」は、${nm(m)}では${L.name}字までです`);
        if (s?.isNew === true) { if (!head || head.length > L.head) bad(`${nm(m)}の新しい見出しは、1〜${L.head}字で入れてください`); const old = heads.find((h) => h.head === head); spot[m] = old ? { menu: old.menu, head } : { menu, head, isNew: true }; continue; }
        const at = heads.find((h) => h.menu === s?.menu && h.head === s?.head); if (!at) return bad(`${nm(m)}の、「${name}」を入れる見出しを選んでください`);
        spot[m] = { menu: at.menu, head: at.head };
      }
      return { m: x, name, spot };
    }),
  };
  const acc = ck(await sb.from("crs_media_accounts").select("id,media").eq("brand_id", brand.id).eq("is_active", true).in("media", media)) as any[], go: any[] = [], gl = media.includes("google") ? (await googleShops(sb, [brand.id])).get(brand.id) : null;
  for (const m of media) {
    const items = opsOf(pick, m), a = m === "google" ? gl : acc.find((x) => x.media === m); if (!items.length) continue;
    if (!a || !(m in shop.media)) bad(`${nm(m)}と、まだつながっていません`);
    const adds = items.filter((i: any) => i.op === "add").map((i: any) => JSON.stringify([i.kind, i.menu, i.head, i.name])); if (new Set(adds).size !== adds.length) bad("同じ名前の品を、同じ見出しに2つ足すことはできません");
    const k = tooMany(items, shop.media[m]); if (k) bad(`${nm(m)}の${k}の、半分より多い品を1度に消すことになります。分けて消してください`);
    go.push([m, a.id, items]);
  }
  if (!go.length) bad("選んだ媒体に、直す物がありません");
  for (const [m, id, items] of go.filter((x) => x[0] !== "google")) if (!ck(await sb.rpc("shp_menu_push", { p_account: id, p_items: items, p_user: c.id }))) throw new GbpError(409, `${nm(m)}には、いま入れている途中です。終わってから、もう一度押してください`);
  // Google は、その場で入れる。ほかの媒体はもう頼んであるので、Google だけがだめでも、止めずに知らせる
  const g = go.find((x) => x[0] === "google"); let warn = "";
  if (g) try { const left = await googlePush(sb, c.id, brand.id, gl, g[2]); if (left.length) warn = `Googleに入れましたが、思ったとおりになっていない品があります: ${left.slice(0, 5).join("、")}`; }
    catch (e) { if (go.length === 1 || !(e instanceof GbpError)) throw e; warn = `Googleには入れられませんでした: ${e.message}`; go.splice(go.indexOf(g), 1); }
  return { pushed: go.map(([m]) => nm(m)), warn };
}

// レジの商品を、いま読み直す（全店の分をまとめて読む。2〜6分）
export async function menuRegister(sb: Sb, c: Caller) {
  if (!c.admin) throw new GbpError(403, "読み直せるのは、社長・本部だけです");
  const { error } = await sb.from("import_run_requests").insert({ job: REG_JOB, requested_by: c.id });
  if (error && error.code !== "23505") { console.error("mnu register", error.code); throw new GbpError(500, "読み直しを頼めませんでした"); } // 23505 = もう頼んである
}

// 人の決めごとを覚える。b.key = 媒体の品: pos（レジの商品名）で「同じ物」／pos: null で「レジに無い物」（keep: true なら、載せておく）／undo で取り消し
//   b.off = レジの商品: 媒体に載せない（undo で取り消し）
export async function menuLink(sb: Sb, c: Caller, brand: any, b: any) {
  if (!c.admin) throw new GbpError(403, "決められるのは、社長・本部だけです");
  const off = b.off !== undefined, key = String((off ? b.off : b.key) ?? ""), T = off ? "mnu_off" : "mnu_links", K = off ? "pos_key" : "name_key", base = { store_id: brand.store_id, [K]: key, updated_by: c.id, updated_at: new Date().toISOString() };
  if (!key || key.length > 200) bad("料理の名前が正しくありません");
  if (b.undo === true) { ck(await sb.from(T).delete().eq("store_id", brand.store_id).eq(K, key)); return; }
  if (!off) {
    if (b.pos !== null && typeof b.pos !== "string") bad("レジの商品を選んでください");
    if (b.pos !== null) { const reg = ck(await sb.rpc("mnu_master", { p_stores: [brand.store_id] })) as any; if (!(reg?.[brand.store_id]?.items ?? []).some((x: any) => x.n === b.pos)) bad("その商品は、このお店のレジにありません"); }
    Object.assign(base, { pos_name: b.pos, keep: b.pos === null && b.keep === true });
  }
  ck(await sb.from(T).upsert(base, { onConflict: `store_id,${K}` }));
}
