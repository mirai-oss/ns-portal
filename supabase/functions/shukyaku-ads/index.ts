// 集客の広告管理（2026-12-23）
// POST { action, ... }。権限は _shared/gbp.ts の gbpCaller と同じ: マスター=全法人／社長・本部=自分の法人の店／店長=自分の所属店だけ／ほか403。
// 費用は社長・本部・マスターだけ（店長には、費用・手入力の費用額・請求書の行をサーバー側で落とす）。
// 手入力の保存は、本人のログインで経営ダッシュボードと同じ関数（ad_fee_save・ad_sales_save）を呼ぶ＝同じ表・同じ権限。
// デプロイ: npx supabase functions deploy shukyaku-ads --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { createClient } from "npm:@supabase/supabase-js@2";
import { type Caller, corsHeaders, GbpError, gbpCaller, jsonRes, type Sb, storesWithCorp, svc, monthGate } from "../_shared/gbp.ts";
import { type Alias, brandOfBook, type Brand, buildAds, coversMonth, effectValues, type Media, monthsBetween, plName, resolver, SKIP_BOOKS, writeName } from "./logic.ts";

const isUuid = (v: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v ?? ""));
const str = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("ads db", r.error.code, r.error.message); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
const audit = (sb: Sb, user: string, action: string, detail: Record<string, unknown>) => sb.from("gbp_audit").insert({ user_id: user, action, location_id: null, detail });
const adminOnly = (c: Caller) => { if (!c.admin) throw new GbpError(403, "この操作は、社長・本部だけができます"); };
const thisMonth = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7);
const OLD_MONTH = "この月は、このお店がほかの会社だったときの分なので、操作できません";

function needStore(c: Caller, id: unknown): string {
  if (!isUuid(id) || !c.storeIds.includes(String(id))) throw new GbpError(403, "このお店は操作できません");
  return String(id);
}
const BRAND_COLS = "id,store_id,name,ad_brand_name,is_active,sort_order";
const brandsOf = async (sb: Sb, storeIds: string[]) =>
  storeIds.length ? ck(await sb.from("shukyaku_brands").select(BRAND_COLS).in("store_id", storeIds).order("sort_order").order("name")) as Brand[] : [];
const mediasAll = async (sb: Sb) => ck(await sb.from("shukyaku_media").select("*").order("sort_order").order("name")) as Media[];
const aliasesAll = async (sb: Sb) => ck(await sb.from("shukyaku_media_alias").select("media_id,source,raw,brand_name_hint,channel_kind").order("raw").limit(1000)) as Alias[];
// 画面に出す媒体は、共通のものと自分の法人のものだけ
const mediaList = (c: Caller, ms: Media[]) => ms.filter((m) => c.master || !m.corporation_id || c.corpIds.includes(m.corporation_id)).map((m) => ({
  id: m.id, name: m.name, kind: m.kind, connect: m.connect, hasNet: m.has_net_reservation, sortOrder: m.sort_order, isActive: m.is_active,
  common: !m.corporation_id, editable: c.admin && (c.master || (!!m.corporation_id && c.corpIds.includes(m.corporation_id))),
}));

async function ads(sb: Sb, c: Caller, b: any) {
  const from = String(b.from ?? ""), to = String(b.to ?? ""), n = monthsBetween(from, to);
  if (n < 1 || n > 24) bad("期間は24か月までで選んでください");
  let ids = c.storeIds;
  let brandId: string | null = null;
  if (b.storeId) ids = [needStore(c, b.storeId)];
  const all = await storesWithCorp(sb);
  const brands = await brandsOf(sb, ids);
  if (b.brandId) {
    const br = brands.find((x) => x.id === b.brandId);
    if (!br) throw new GbpError(403, "この看板は操作できません");
    brandId = br.id; ids = [br.store_id];
  }
  const [raw, medias, aliases, gate] = await Promise.all([
    sb.rpc("shukyaku_ads_month", { p_store_ids: ids, p_from: from, p_to: to }).then(ck),
    mediasAll(sb), aliasesAll(sb), monthGate(sb, c),
  ]);
  // 月ごとの会社で絞る（books は「いつから予約帳があるか」の情報だけで、行は作らないので残す）
  const data = raw as any;
  for (const k of ["pl", "ad", "effects", "rsv", "excluded"]) data[k] = (data[k] ?? []).filter((x: any) => gate(x.store_id, x.ym));
  const out = buildAds({
    raw: raw as any, stores: all.filter((s) => ids.includes(s.id)), brands: brands.filter((x) => ids.includes(x.store_id)),
    medias, aliases, thisMonth: thisMonth(), from, to, showCost: c.admin,
  });
  // 看板で絞るときも、看板が決まっていない行は返す（画面で分けて見せる・選んでもらう）
  if (brandId) out.rows = out.rows.filter((r) => r.brandId === brandId || r.brandId === null);
  return { ...out, medias: mediaList(c, medias), showCost: c.admin };
}

// 本人のログインで呼ぶ（auth.uid() が本人になり、経営ダッシュボードと同じ権限の決まりがかかる）
async function asUser(req: Request, fn: string, args: Record<string, unknown>) {
  const uc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data, error } = await uc.rpc(fn, args);
  if (error) {
    console.error("ads rpc", fn, error.code);
    throw new GbpError(400, error.code === "P0001" ? error.message : "保存できませんでした");
  }
  return data;
}
// 経営ダッシュボードの保存後と同じ: 広告の集計を裏で作り直す
function refreshKd() {
  const p = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/keiei-kd-refresh`, {
    method: "POST", headers: { Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ op: "entries", kinds: ["ad"] }),
  }).then((r) => r.text()).catch(() => "");
  (globalThis as any).EdgeRuntime?.waitUntil(p);
}

// 保存の対象（店・看板・媒体・月）。経営ダッシュボードの保存関数は「店名か看板名」で受け取る
async function target(sb: Sb, c: Caller, b: any) {
  const storeId = needStore(c, b.storeId), ym = String(b.ym ?? "");
  if (monthsBetween(ym, ym) !== 1) bad("月を選んでください");
  if (!(await monthGate(sb, c))(storeId, ym)) throw new GbpError(403, OLD_MONTH);
  const store = (await storesWithCorp(sb)).find((s) => s.id === storeId)!;
  const brands = (await brandsOf(sb, [storeId])).filter((x) => x.is_active);
  let brand: Brand | null = null;
  if (b.brandId) { brand = brands.find((x) => x.id === b.brandId) ?? null; if (!brand) throw new GbpError(403, "この看板は操作できません"); }
  else if (brands.length > 1) bad("看板を選んでください");
  else brand = brands[0] ?? null;
  const [medias, aliases] = await Promise.all([mediasAll(sb), aliasesAll(sb)]);
  const media = medias.find((m) => m.id === b.mediaId && (!m.corporation_id || m.corporation_id === store.corporationId));
  if (!media) bad("媒体を選んでください");
  const adBrand = brand?.ad_brand_name ?? "";
  if (adBrand) {
    // 保存関数は看板名からお店を探す。過去の記録が無い看板名は見つけられないので、先に確かめる
    const hit = ck(await sb.rpc("_ad_store", { p_name: adBrand }));
    if (hit !== storeId) bad("この看板は、経営ダッシュボードの広告管理にまだ登録がないため、ここからは保存できません");
  }
  const resolve = resolver(medias, aliases);
  const same = (raw: string) => resolve("ad", raw, store.corporationId).media?.id === media!.id;
  return { storeId, ym, store, brands, brand, media: media!, aliases, adBrand, pName: adBrand || store.name, resolve, same };
}

async function saveCost(req: Request, sb: Sb, c: Caller, b: any) {
  adminOnly(c);
  const t = await target(sb, c, b);
  const s = String(b.cost ?? "").replace(/[,¥￥\s]/g, ""), cost = s === "" ? 0 : Number(s);
  if (!Number.isFinite(cost) || cost < 0 || cost > 1e10) bad("金額を数字で入れてください");
  const pl = ck(await sb.from("pl_entries").select("sub_item").eq("item", "広告宣伝費").is("deleted_at", null).like("source", "自動｜%")
    .eq("store_id", t.storeId).eq("year_month", t.ym)) as any[];
  if (pl.some((p) => t.resolve("pl", plName(p.sub_item ?? ""), t.store.corporationId).media?.id === t.media.id)) {
    throw new GbpError(409, "この月のこの媒体は、請求書から費用が入っています。二重にならないように、手入力はできません");
  }
  const cur = (ck(await sb.from("ad_costs").select("media_name,plan_name,source").eq("store_id", t.storeId).eq("brand_name", t.adBrand).eq("year_month", t.ym)) as any[])
    .filter((x) => t.same(x.media_name));
  if (cur.length > 1) throw new GbpError(409, "この月は内訳（プラン）が分かれています。経営ダッシュボードの広告管理で直してください");
  if (cur[0]?.source === "請求書") throw new GbpError(409, "この費用は請求書から入ったものなので、ここでは変えられません");
  if (!cur.length && !cost) bad("金額を入れてください");
  const name = cur[0]?.media_name ?? writeName(t.media, t.aliases);
  await asUser(req, "ad_fee_save", {
    p_store_name: t.pName, p_ym: t.ym, p_ym_to: "", p_media: name, p_plan: cur[0]?.plan_name ?? "一式", p_cost: cost, p_memo: str(b.memo, 100),
  });
  await audit(sb, c.id, "ads_save_cost", { store_id: t.storeId, brand: t.adBrand, ym: t.ym, media: name, deleted: !cost });
  refreshKd();
  return { ok: true };
}

async function saveEffect(req: Request, sb: Sb, c: Caller, b: any) {
  const t = await target(sb, c, b);
  const change: Record<string, unknown> = {};
  for (const k of ["access", "tel", "netGroups", "netPeople"]) {
    if (b[k] === undefined || b[k] === null) continue;
    const s = String(b[k]).replace(/[,\s]/g, "");
    if (s !== "" && !(Number(s) >= 0 && Number(s) <= 1e9)) bad("数字を入れてください");
    change[k] = s;
  }
  if (!Object.keys(change).length) bad("変えるものがありません");
  if (change.netGroups !== undefined || change.netPeople !== undefined) {
    const books = ck(await sb.rpc("shukyaku_ads_month", { p_store_ids: [t.storeId], p_from: t.ym, p_to: t.ym })) as any;
    const covered = (books.books as any[]).some((x) => {
      if (SKIP_BOOKS.has(x.source + "|" + x.account) || !coversMonth(x.first_visit, t.ym)) return false;
      const bk = brandOfBook(t.brands, x.source, x.account);
      return bk.shared || !t.brand || bk.brand?.id === t.brand.id;
    });
    if (covered) throw new GbpError(409, "この月のネット予約は、予約帳から自動で入ります");
  }
  const cur = (ck(await sb.from("ad_effects").select("*").eq("store_id", t.storeId).eq("brand_name", t.adBrand).eq("year_month", t.ym)) as any[])
    .filter((x) => t.same(x.media_name));
  if (cur.length > 1) throw new GbpError(409, "同じ媒体の記録が2つあります。経営ダッシュボードの広告管理で直してください");
  const values = effectValues(cur[0] ?? null, change);
  if (!cur.length && Object.values(values).every((v) => !Number(v))) bad("数字を入れてください");
  const name = cur[0]?.media_name ?? writeName(t.media, t.aliases);
  await asUser(req, "ad_sales_save", { p_store_name: t.pName, p_ym: t.ym, p_media: name, p_values: values });
  await audit(sb, c.id, "ads_save_effect", { store_id: t.storeId, brand: t.adBrand, ym: t.ym, media: name, fields: Object.keys(change) });
  refreshKd();
  return { ok: true };
}

async function costBrandSet(sb: Sb, c: Caller, b: any) {
  adminOnly(c);
  if (!isUuid(b.plEntryId)) bad("費用が見つかりません");
  const p: any = ck(await sb.from("pl_entries").select("id,store_id,year_month,item,deleted_at,source").eq("id", b.plEntryId).maybeSingle());
  if (!p || p.item !== "広告宣伝費" || p.deleted_at || !String(p.source ?? "").startsWith("自動｜") || !c.storeIds.includes(p.store_id)) {
    throw new GbpError(403, "この費用は操作できません");
  }
  if (!(await monthGate(sb, c))(p.store_id, p.year_month)) throw new GbpError(403, OLD_MONTH);
  if (!b.brandId) ck(await sb.from("shukyaku_pl_brand").delete().eq("pl_entry_id", p.id));
  else {
    if (!(await brandsOf(sb, [p.store_id])).some((x) => x.id === b.brandId)) throw new GbpError(403, "この看板は操作できません");
    ck(await sb.from("shukyaku_pl_brand").upsert({ pl_entry_id: p.id, brand_id: b.brandId, updated_by: c.id, updated_at: new Date().toISOString() }));
  }
  await audit(sb, c.id, "cost_brand_set", { pl_entry_id: p.id, brand_id: b.brandId || null });
  return { ok: true };
}

const KINDS = ["gourmet", "map", "sns", "ad", "agency", "gaihan", "other"];
async function mediaSave(sb: Sb, c: Caller, b: any) {
  adminOnly(c);
  const name = str(b.name, 40);
  if (!name) bad("名前を入れてください");
  const kind = KINDS.includes(b.kind) ? b.kind : "other";
  const all = await mediasAll(sb);
  const old = b.id ? all.find((m) => m.id === b.id) : null;
  if (b.id && !old) bad("媒体が見つかりません");
  let corp: string | null;
  if (old) {
    corp = old.corporation_id;
    if (!c.master && (!corp || !c.corpIds.includes(corp))) throw new GbpError(403, "この媒体は、共通のものなので変えられません");
  } else if (c.master) corp = b.corporationId && c.corpIds.includes(b.corporationId) ? b.corporationId : null;
  else {
    corp = b.corporationId ? String(b.corporationId) : c.corpIds[0] ?? null;
    if (!corp || !c.corpIds.includes(corp)) throw new GbpError(403, "この法人には足せません");
  }
  if (all.some((m) => m.id !== old?.id && m.name === name && (!m.corporation_id || !corp || m.corporation_id === corp))) bad("同じ名前の媒体があります");
  const row = {
    name, kind, is_active: b.isActive !== false, updated_at: new Date().toISOString(),
    sort_order: Number.isFinite(Number(b.sortOrder)) ? Math.max(0, Math.min(9999, Math.round(Number(b.sortOrder)))) : old?.sort_order ?? 500,
  };
  const saved: any = old
    ? ck(await sb.from("shukyaku_media").update(row).eq("id", old.id).select("id").single())
    : ck(await sb.from("shukyaku_media").insert({ ...row, corporation_id: corp }).select("id").single());
  // 名前を変えても、前の名前で保存した記録が同じ媒体に数えられるようにする
  if (old && old.name !== name) {
    ck(await sb.from("shukyaku_media_alias").upsert({ source: "ad", raw: old.name, media_id: old.id }, { onConflict: "source,raw", ignoreDuplicates: true }));
  }
  await audit(sb, c.id, "media_save", { media_id: saved.id, name, corporation_id: corp, is_active: row.is_active });
  return { ok: true, id: saved.id };
}

async function aliasSave(sb: Sb, c: Caller, b: any) {
  if (!c.master) throw new GbpError(403, "名前の割り当ては、全部の法人に効くため、マスターだけができます");
  const source = String(b.source ?? ""), raw = str(b.raw, 100);
  if (!["pl", "ad", "rsv_tabelog", "rsv_dinii"].includes(source) || !raw) bad("名前が見つかりません");
  const rsv = source.startsWith("rsv_");
  const kind = !rsv ? null : ["net", "tel", "gaihan", "walkin", "other"].includes(b.channelKind) ? b.channelKind : "net";
  const mediaId = b.mediaId ? String(b.mediaId) : null;
  if (mediaId && !(await mediasAll(sb)).some((m) => m.id === mediaId)) bad("媒体を選んでください");
  if (!mediaId && !["tel", "walkin", "other"].includes(kind ?? "")) bad("媒体を選んでください");
  ck(await sb.from("shukyaku_media_alias").upsert({ source, raw, media_id: mediaId, brand_name_hint: str(b.brandNameHint, 40), channel_kind: kind }, { onConflict: "source,raw" }));
  await audit(sb, c.id, "alias_save", { source, raw, media_id: mediaId, channel_kind: kind });
  return { ok: true };
}

export async function handle(req: Request, sb: Sb, c: Caller, b: any) {
  switch (String(b.action ?? "")) {
    case "ads": return await ads(sb, c, b);
    case "medias": return { medias: mediaList(c, await mediasAll(sb)) };
    case "ads_save_cost": return await saveCost(req, sb, c, b);
    case "ads_save_effect": return await saveEffect(req, sb, c, b);
    case "cost_brand_set": return await costBrandSet(sb, c, b);
    case "media_save": return await mediaSave(sb, c, b);
    case "alias_save": return await aliasSave(sb, c, b);
  }
  throw new GbpError(400, "不明な操作です");
}

if (import.meta.main) Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです" }, 400); }
  const sb = svc();
  try {
    return jsonRes(req, await handle(req, sb, await gbpCaller(req, sb), b ?? {}));
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code }, e.status);
    console.error("shukyaku-ads", (e as Error)?.name, String((e as Error)?.message ?? "").slice(0, 200));
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
});
