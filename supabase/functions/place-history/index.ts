// 物件（場所）ごとの履歴（2026-12-23・第1段）
// POST { action: list | detail | place_save | tenant_save }。使えるのはマスター（users.is_master）だけ。ほかは 403。
// 会社・看板・運営の形・契約の会社の表は読むだけ（会社の変更は権限にも効くので、法人・店舗マスタで行う）。
// 変更の記録（place_log）は、DBのトリガーが書き込みと同時に残す。
// デプロイ: npx supabase functions deploy place-history --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
// deno-lint-ignore-file no-explicit-any
import { type Caller, corsHeaders, GbpError, gbpCaller, jsonRes, type Sb, storesWithCorp, svc } from "../_shared/gbp.ts";
import { type Alias, type Brand, buildAds, type Media } from "../shukyaku-ads/logic.ts";
import { changes, coversDay, isDate, monthly, type Period, type Tenant, timeline } from "./logic.ts";

const isUuid = (v: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v ?? ""));
const str = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n) || null;
const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => {
  if (r.error) {
    console.error("place db", r.error.code, r.error.message);
    if (r.error.code === "23P01") throw new GbpError(409, "同じ店の期間が重なっています。「いつから」「いつまで」を見直してください");
    throw new GbpError(500, "保存・読み込みに失敗しました");
  }
  return r.data;
};
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const TENANT_COLS = "id,place_id,store_id,label,corp_label,business_type,valid_from,valid_to,note,is_void";
const PLACE_COLS = "id,name,postal_code,address,building,floor,memo,address_checked,is_active";

// 店（拠点の種類が store のもの）と、会社・取引先の名前
async function names(sb: Sb) {
  const [stores, kinds, corps] = await Promise.all([
    storesWithCorp(sb),
    sb.from("stores").select("id,location_type").then(ck) as Promise<any[]>,
    sb.from("corporations").select("id,name,display_name").then(ck) as Promise<any[]>,
  ]);
  const corp = new Map(corps.map((c: any) => [c.id, c.display_name || c.name]));
  const store = new Map(stores.map((s) => [s.id, s]));
  const shops = new Set(kinds.filter((k: any) => k.location_type === "store").map((k: any) => k.id));
  return { stores, store, corp, shops, storeName: (id: string) => store.get(id)?.name ?? "" };
}
const choices = (x: Awaited<ReturnType<typeof names>>) => x.stores.filter((s) => x.shops.has(s.id)).map((s) => ({ id: s.id, name: s.name }));

async function list(sb: Sb) {
  const [x, places, tenants] = await Promise.all([
    names(sb),
    sb.from("places").select(PLACE_COLS).eq("is_active", true).order("created_at").order("name").limit(1000).then(ck) as Promise<any[]>,
    sb.from("place_tenants").select(TENANT_COLS).eq("is_void", false).limit(1000).then(ck) as Promise<Tenant[]>,
  ]);
  const d = today();
  const order = (p: any) => Math.min(...tenants.filter((t) => t.place_id === p.id && t.store_id).map((t) => x.store.get(t.store_id!)?.sortOrder ?? 9999), 99999);
  return {
    stores: choices(x),
    places: [...places].sort((a, b) => order(a) - order(b)).map((p) => {
      const all = tenants.filter((t) => t.place_id === p.id);
      const now = all.filter((t) => coversDay(t, d)).map((t) => ({
        name: t.label || x.storeName(t.store_id ?? ""),
        corp: t.store_id ? x.corp.get(x.store.get(t.store_id)?.corporationId ?? "") ?? "" : t.corp_label ?? "",
      }));
      return { ...p, now, past: all.map((t) => [t.label || x.storeName(t.store_id ?? ""), t.business_type].filter(Boolean).join(" ")) };
    }),
  };
}

async function findPlace(sb: Sb, id: unknown) {
  if (!isUuid(id)) bad("物件が見つかりません");
  const p: any = ck(await sb.from("places").select(PLACE_COLS).eq("id", id).maybeSingle());
  if (!p) throw new GbpError(404, "物件が見つかりません");
  return p;
}

async function detail(sb: Sb, b: any) {
  const place = await findPlace(sb, b.placeId);
  const tenants = ck(await sb.from("place_tenants").select(TENANT_COLS).eq("place_id", place.id).order("valid_from", { nullsFirst: true }).order("created_at")) as Tenant[];
  const ids = [...new Set(tenants.filter((t) => !t.is_void && t.store_id).map((t) => t.store_id!))];
  const of = async (table: string, cols: string) => ids.length ? ck(await sb.from(table).select(cols).in("store_id", ids)) as any[] : [];
  const [x, cp, br, op, lp, brands, vendors, shuBrands, medias, aliases, hist] = await Promise.all([
    names(sb),
    of("store_corporation_periods", "store_id,corporation_id,valid_from,valid_to"),
    of("store_brand_relations", "store_id,brand_id,is_primary,effective_from,effective_to"),
    of("store_operation_relations", "store_id,relation_type,operator_entity_type,operator_entity_id,effective_from,effective_to"),
    of("store_lease_corporation_periods", "store_id,corporation_id,valid_from,valid_to"),
    sb.from("brands").select("id,name,display_name").then(ck) as Promise<any[]>,
    sb.from("vendors").select("id,name").limit(5000).then(ck) as Promise<any[]>,
    of("shukyaku_brands", "id,store_id,name,ad_brand_name,is_active,sort_order") as Promise<Brand[]>,
    sb.from("shukyaku_media").select("*").then(ck) as Promise<Media[]>,
    sb.from("shukyaku_media_alias").select("media_id,source,raw,brand_name_hint,channel_kind").limit(1000).then(ck) as Promise<Alias[]>,
    sb.rpc("place_history", { p_place: place.id }).then(ck) as Promise<any>,
  ]);
  const brand = new Map(brands.map((v: any) => [v.id, v.display_name || v.name]));
  const vendor = new Map(vendors.map((v: any) => [v.id, v.name]));
  const corp = (id: string) => x.corp.get(id) ?? "不明の会社";
  const KIND: Record<string, string> = { direct: "直営", outsourcing: "業務委託", sublease: "転貸" };
  const periods: Record<string, Period[]> = {
    corp: cp.map((p) => ({ store_id: p.store_id, name: corp(p.corporation_id), from: p.valid_from, to: p.valid_to })),
    brand: br.map((p) => ({ store_id: p.store_id, name: brand.get(p.brand_id) ?? "", from: p.effective_from, to: p.effective_to })),
    operation: op.map((p) => {
      const who = p.operator_entity_type === "corporation" ? corp(p.operator_entity_id) : vendor.get(p.operator_entity_id) ?? "";
      return { store_id: p.store_id, name: (KIND[p.relation_type] ?? p.relation_type) + (who ? `（${who}）` : ""), from: p.effective_from, to: p.effective_to };
    }),
    lease: lp.map((p) => ({ store_id: p.store_id, name: corp(p.corporation_id), from: p.valid_from, to: p.valid_to })),
  };
  const segs = timeline(tenants, x.storeName, periods);
  const ads = hist.ads
    ? buildAds({
      raw: hist.ads, stores: x.stores.filter((s) => ids.includes(s.id)), brands: shuBrands, medias, aliases,
      thisMonth: today().slice(0, 7), from: hist.from, to: hist.to, showCost: true,
    })
    : { rows: [], excluded: [] as { ym: string; storeId: string; storeName: string }[] };
  const m = monthly(hist.months, ads.rows, tenants, x.storeName, hist.from, hist.to, today().slice(0, 7));
  return {
    place,
    tenants: tenants.map((t) => ({ ...t, storeName: t.store_id ? x.storeName(t.store_id) : "" })),
    segments: segs, changes: changes(segs), ...m,
    // 「PL（損益）に広告費を入れない」設定の月（この物件にいた月だけ）
    excluded: ads.excluded.filter((e) => m.storeMonths.some((s) => s.storeId === e.storeId && s.ym === e.ym)),
    stores: choices(x), today: today(),
  };
}

async function placeSave(sb: Sb, c: Caller, b: any) {
  const old = b.id ? await findPlace(sb, b.id) : null;
  const name = str(b.name, 80);
  if (!name) bad("物件の名前を入れてください");
  const address = str(b.address, 200);
  const row = {
    name, postal_code: str(b.postalCode, 20), address, building: str(b.building, 100), floor: str(b.floor, 20), memo: str(b.memo, 500),
    address_checked: !!address && b.addressChecked === true, updated_by: c.id, updated_at: new Date().toISOString(),
  };
  const saved: any = old
    ? ck(await sb.from("places").update(row).eq("id", old.id).select("id").single())
    : ck(await sb.from("places").insert(row).select("id").single());
  return { ok: true, id: saved.id };
}

async function tenantSave(sb: Sb, c: Caller, b: any) {
  let old: Tenant | null = null;
  if (b.id) {
    if (!isUuid(b.id)) bad("記録が見つかりません");
    old = ck(await sb.from("place_tenants").select(TENANT_COLS).eq("id", b.id).maybeSingle()) as Tenant | null;
    if (!old) throw new GbpError(404, "記録が見つかりません");
  }
  const stamp = { updated_by: c.id, updated_at: new Date().toISOString() };
  // 取り消し・元に戻す（行は消さない）
  if (old && typeof b.isVoid === "boolean") {
    ck(await sb.from("place_tenants").update({ is_void: b.isVoid, ...stamp }).eq("id", old.id));
    return { ok: true, id: old.id };
  }
  const date = (v: unknown) => {
    const s = String(v ?? "").trim();
    if (s && !isDate(s)) bad("日付を正しく入れてください");
    return s || null;
  };
  const from = date(b.validFrom), to = date(b.validTo);
  if (from && to && to < from) bad("「いつまで」は「いつから」より後の日にしてください");
  // どの店の記録かは、後から付け替えない（間違えたときは取り消して作り直す）
  let storeId: string | null = old ? old.store_id : null;
  if (!old && b.storeId) {
    const x = await names(sb);
    if (!x.shops.has(String(b.storeId))) bad("お店を選んでください");
    storeId = String(b.storeId);
  }
  const row = {
    label: str(b.label, 80), corp_label: str(b.corpLabel, 80), business_type: str(b.businessType, 60),
    valid_from: from, valid_to: to, note: str(b.note, 500), ...stamp,
  };
  if (!storeId && !row.label) bad("店の名前を入れてください");
  if (old) {
    ck(await sb.from("place_tenants").update(row).eq("id", old.id));
    return { ok: true, id: old.id };
  }
  const place = await findPlace(sb, b.placeId);
  const saved: any = ck(await sb.from("place_tenants").insert({ ...row, place_id: place.id, store_id: storeId, created_by: c.id }).select("id").single());
  return { ok: true, id: saved.id };
}

export async function handle(sb: Sb, c: Caller, b: any) {
  if (!c.master) throw new GbpError(403, "この画面は、社長（マスター）だけが使えます");
  switch (String(b.action ?? "")) {
    case "list": return await list(sb);
    case "detail": return await detail(sb, b);
    case "place_save": return await placeSave(sb, c, b);
    case "tenant_save": return await tenantSave(sb, c, b);
  }
  throw new GbpError(400, "不明な操作です");
}

export async function serve(req: Request, sb: Sb): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです" }, 400); }
  try {
    return jsonRes(req, await handle(sb, await gbpCaller(req, sb), b ?? {}));
  } catch (e) {
    if (e instanceof GbpError) return jsonRes(req, { error: e.message, code: e.code }, e.status);
    console.error("place-history", (e as Error)?.name, String((e as Error)?.message ?? "").slice(0, 200));
    return jsonRes(req, { error: "うまくいきませんでした。少し待ってやり直してください" }, 500);
  }
}
if (import.meta.main) Deno.serve((req: Request) => serve(req, svc()));
