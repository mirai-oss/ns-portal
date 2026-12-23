// 広告管理の数字の決め方（DBから取った集計を、画面の行にする。ここは通信をしない＝テストできる）
export type Media = { id: string; corporation_id: string | null; name: string; kind: string; connect: string; has_net_reservation: boolean; sort_order: number; is_active: boolean };
export type Alias = { media_id: string | null; source: string; raw: string; brand_name_hint: string; channel_kind: string | null };
export type Brand = { id: string; store_id: string; name: string; ad_brand_name: string; is_active: boolean; sort_order: number };
export type Store = { id: string; name: string; corporationId: string | null; sortOrder: number };
export type Raw = {
  pl: { id: string; ym: string; store_id: string; source: string; raw: string; amount: number; brand_id: string | null }[];
  ad: { ym: string; store_id: string; brand_name: string; raw: string; source: string; amount: number }[];
  effects: { ym: string; store_id: string; brand_name: string; raw: string; access_count: number | null; net_groups: number | null; net_people: number | null; tel_count: number | null }[];
  rsv: { ym: string; store_id: string; source: string; account: string; raw: string; cancelled: boolean; groups: number; people: number }[];
  books: { store_id: string; source: string; account: string; first_visit: string }[];
  excluded: { ym: string; store_id: string }[];
};
export type Row = {
  ym: string; storeId: string; storeName: string; brandId: string | null; brandName: string; mediaId: string | null; mediaName: string; raw?: string;
  cost: number | null; costSource: string | null; costManual?: number; pl?: { id: string; brandId: string | null; amount: number }[];
  access: number | null; tel: number | null; netGroups: number | null; netPeople: number | null; netSource: string | null;
  telReservations: number | null; gaihanGroups: number | null; gaihanPeople: number | null; cancels: number | null; partial: boolean;
};
export type Unmapped = { source: string; raw: string; count: number; amount?: number };

// 使わない予約帳: 黒霧屋 新横浜の食べログノート分は、ダイニーの台帳に一本化した（2026-09-03 社長指示。足すと二重になる）
export const SKIP_BOOKS = new Set(["tabelog_note|黒霧屋 新横浜"]);
export const plName = (raw: string) => String(raw ?? "").replace(/[\s　]*外部連携:.*$/, "").trim();
const rsvSource = (s: string) => s === "dinii" ? "rsv_dinii" : "rsv_tabelog";

// 媒体の名前合わせ: 対応表 → 同じ名前の媒体。ほかの法人だけの媒体には当てない
export function resolver(medias: Media[], aliases: Alias[]) {
  const byId = new Map(medias.map((m) => [m.id, m]));
  const al = new Map(aliases.map((a) => [a.source + "|" + a.raw, a]));
  const mine = (m: Media | undefined, corp: string | null) => !!m && (!m.corporation_id || m.corporation_id === corp);
  return (source: string, raw: string, corp: string | null): { media: Media | null; alias: Alias | null; known: boolean } => {
    const a = al.get(source + "|" + raw) ?? null;
    if (a && !a.media_id) return { media: null, alias: a, known: true };
    if (a && mine(byId.get(a.media_id!), corp)) return { media: byId.get(a.media_id!)!, alias: a, known: true };
    const m = (source === "pl" || source === "ad") ? medias.find((x) => x.name === raw && mine(x, corp)) ?? null : null;
    return { media: m, alias: null, known: !!m };
  };
}

// 広告DBの看板名 → 看板。空は主看板。看板が1つの店はその看板
export function brandOfName(brands: Brand[], name: string): Brand | null {
  if (name) return brands.find((b) => b.ad_brand_name === name) ?? (brands.length === 1 ? brands[0] : null);
  if (brands.length === 1) return brands[0];
  return brands.find((b) => !b.ad_brand_name) ?? null;
}
// 予約帳の看板。ダイニーの台帳は何看板かで1冊（shared）
export function brandOfBook(brands: Brand[], source: string, account: string): { brand: Brand | null; shared: boolean } {
  if (source === "dinii" && brands.length > 1) return { brand: null, shared: true };
  if (brands.length === 1) return { brand: brands[0], shared: false };
  return { brand: brands.find((b) => b.ad_brand_name === account) ?? brands.find((b) => !b.ad_brand_name) ?? null, shared: false };
}
// その月を丸ごとカバーしているか（月初の数日は定休日などで予約が無いことがあるので7日まで許す）
export const coversMonth = (firstVisit: string, ym: string) => firstVisit <= ym + "-07";

export function buildAds(o: { raw: Raw; stores: Store[]; brands: Brand[]; medias: Media[]; aliases: Alias[]; thisMonth: string; from: string; to: string; showCost: boolean }) {
  const { raw, showCost } = o;
  const resolve = resolver(o.medias, o.aliases);
  const storeMap = new Map(o.stores.map((s) => [s.id, s]));
  const brandsBy = new Map<string, Brand[]>();
  for (const b of o.brands.filter((x) => x.is_active)) brandsBy.set(b.store_id, [...(brandsBy.get(b.store_id) ?? []), b]);
  const brandsFor = (s: string) => brandsBy.get(s) ?? [];
  const rows = new Map<string, Row>();
  const unmapped = new Map<string, Unmapped>();
  const miss = (source: string, name: string, count: number, amount?: number) => {
    const u = unmapped.get(source + "|" + name) ?? { source, raw: name, count: 0, ...(amount === undefined ? {} : { amount: 0 }) };
    u.count += count; if (amount !== undefined) u.amount = (u.amount ?? 0) + amount;
    unmapped.set(source + "|" + name, u);
  };
  const corpOf = (s: string) => storeMap.get(s)?.corporationId ?? null;
  const mkey = (m: Media | null, name: string) => m ? m.id : "raw:" + name;
  // name: 媒体が決まらないときの表示名
  const row = (ym: string, storeId: string, brand: Brand | null, m: Media | null, name: string): Row => {
    const k = [ym, storeId, brand?.id ?? "", m ? m.id : "raw:" + name].join("|");
    let r = rows.get(k);
    if (!r) {
      r = {
        ym, storeId, storeName: storeMap.get(storeId)?.name ?? "", brandId: brand?.id ?? null,
        brandName: brand?.name ?? (brandsFor(storeId).length > 1 ? "看板の区別なし" : ""),
        mediaId: m?.id ?? null, mediaName: m?.name ?? (name ? "未分類（" + name + "）" : "媒体の区別なし"), ...(m ? {} : { raw: name }),
        cost: null, costSource: null, access: null, tel: null, netGroups: null, netPeople: null, netSource: null, telReservations: null, gaihanGroups: null, gaihanPeople: null, cancels: null,
        partial: ym >= o.thisMonth,
      };
      rows.set(k, r);
    }
    return r;
  };
  const add = (a: number | null, b: number) => (a ?? 0) + b;

  // ---- 費用: 月×店×媒体ごとに、PLの自動があればそれだけ（ad_costs は足さない）----
  if (showCost) {
    const plRows = new Map<string, Row>(); // 月×店×媒体 → PLの行（手入力の額を添える先）
    for (const p of raw.pl) {
      const name = plName(p.raw), { media } = resolve("pl", name, corpOf(p.store_id)), amt = Number(p.amount) || 0;
      if (!media) miss("pl", name, 1, amt);
      const bs = brandsFor(p.store_id);
      const brand = bs.find((b) => b.id === p.brand_id) ?? (bs.length === 1 ? bs[0] : null);
      const r = row(p.ym, p.store_id, brand, media, name || "名前なし");
      r.cost = add(r.cost, amt);
      const label = p.source === "自動｜請求書" ? "請求書" : "PLの自動";
      r.costSource = r.costSource === "請求書" ? r.costSource : label;
      (r.pl ??= []).push({ id: p.id, brandId: p.brand_id, amount: amt });
      const k = [p.ym, p.store_id, mkey(media, name || "名前なし")].join("|");
      if (!plRows.has(k)) plRows.set(k, r);
    }
    const rank = ["以前の表", "請求書", "手入力"];
    for (const a of raw.ad) {
      const { media } = resolve("ad", a.raw, corpOf(a.store_id)), amt = Number(a.amount) || 0;
      if (!media) miss("ad", a.raw, 1, amt);
      const pl = plRows.get([a.ym, a.store_id, mkey(media, a.raw)].join("|"));
      if (pl) { pl.costManual = add(pl.costManual ?? null, amt); continue; }
      const bs = brandsFor(a.store_id), brand = brandOfName(bs, a.brand_name);
      const r = row(a.ym, a.store_id, brand, media, a.raw);
      if (!brand && a.brand_name) r.brandName = a.brand_name;
      r.cost = add(r.cost, amt);
      const src = a.source === "手入力" ? "手入力" : a.source === "請求書" ? "請求書" : "以前の表";
      if (rank.indexOf(src) > rank.indexOf(r.costSource ?? "")) r.costSource = src;
    }
  }

  // ---- 予約帳 ----
  const books = raw.books.filter((b) => !SKIP_BOOKS.has(b.source + "|" + b.account));
  const covered = (storeId: string, brandId: string | null, ym: string) => books.some((b) => {
    if (b.store_id !== storeId || !coversMonth(b.first_visit, ym)) return false;
    const x = brandOfBook(brandsFor(storeId), b.source, b.account);
    return x.shared || !brandId || x.brand?.id === brandId;
  });
  for (const v of raw.rsv) {
    if (SKIP_BOOKS.has(v.source + "|" + v.account)) continue;
    const src = rsvSource(v.source), { media, alias, known } = resolve(src, v.raw, corpOf(v.store_id));
    if (!known) { if (!v.cancelled) miss(src, v.raw, Number(v.groups)); continue; }
    const kind = alias?.channel_kind ?? "net";
    if (kind !== "net" && kind !== "tel" && kind !== "gaihan") continue;
    if (kind === "gaihan" && v.cancelled) continue;
    const bs = brandsFor(v.store_id), book = brandOfBook(bs, v.source, v.account);
    const brand = book.shared ? bs.find((b) => b.name === alias?.brand_name_hint) ?? null : book.brand;
    const r = row(v.ym, v.store_id, brand, media, "");
    // 月の途中から予約帳が始まった月は、数が欠けるので使わない（下の ad_effects の値にする）
    const full = covered(v.store_id, brand?.id ?? null, v.ym);
    if (kind === "tel") { if (!v.cancelled) r.telReservations = add(r.telReservations, Number(v.groups)); continue; }
    // 外販（いちご屋・Ring-style など）は、ネット予約と分けて数える（2026-12-23 社長確認）
    if (kind === "gaihan") { r.gaihanGroups = add(r.gaihanGroups, Number(v.groups)); r.gaihanPeople = add(r.gaihanPeople, Number(v.people)); continue; }
    if (!full) continue;
    r.netSource = "予約帳";
    r.netGroups = add(r.netGroups, v.cancelled ? 0 : Number(v.groups));
    r.netPeople = add(r.netPeople, v.cancelled ? 0 : Number(v.people));
    r.cancels = add(r.cancels, v.cancelled ? Number(v.groups) : 0);
  }

  // ---- 手入力（アクセス・電話。予約帳が無い月はネット予約も）----
  const pos = (v: unknown) => Number(v) > 0 ? Number(v) : null;
  for (const e of raw.effects) {
    const { media } = resolve("ad", e.raw, corpOf(e.store_id));
    const access = pos(e.access_count), tel = pos(e.tel_count), g = pos(e.net_groups), p = pos(e.net_people);
    const brand = brandOfName(brandsFor(e.store_id), e.brand_name);
    const useNet = !covered(e.store_id, brand?.id ?? null, e.ym) && (g !== null || p !== null);
    if (access === null && tel === null && !useNet) continue;
    if (!media) miss("ad", e.raw, 1, showCost ? 0 : undefined);
    const r = row(e.ym, e.store_id, brand, media, e.raw);
    if (access !== null) r.access = add(r.access, access);
    if (tel !== null) r.tel = add(r.tel, tel);
    if (useNet) {
      if (g !== null) r.netGroups = add(r.netGroups, g);
      if (p !== null) r.netPeople = add(r.netPeople, p);
      r.netSource = "手入力";
    }
  }

  // 予約帳が丸ごとある月の、ネット予約がある媒体で1件も無いものは 0（未入力ではない）。何看板かで1冊の店は付けない
  for (const r of rows.values()) {
    if (r.netGroups !== null || !r.mediaId) continue;
    const m = o.medias.find((x) => x.id === r.mediaId);
    const bs = brandsFor(r.storeId);
    if (!m?.has_net_reservation || (bs.length > 1 && !r.brandId)) continue;
    const mine = books.filter((b) => b.store_id === r.storeId && coversMonth(b.first_visit, r.ym) && !brandOfBook(bs, b.source, b.account).shared &&
      (brandOfBook(bs, b.source, b.account).brand?.id ?? null) === r.brandId);
    if (mine.length) { r.netGroups = 0; r.netPeople = 0; r.netSource = "予約帳"; }
  }

  const order = new Map(o.medias.map((m) => [m.id, m.sort_order]));
  const list = [...rows.values()]
    .filter((r) => [r.cost, r.access, r.tel, r.netGroups, r.telReservations, r.gaihanGroups, r.cancels].some((v) => v !== null))
    .sort((a, b) => b.ym.localeCompare(a.ym) || (storeMap.get(a.storeId)!.sortOrder - storeMap.get(b.storeId)!.sortOrder) ||
      ((order.get(a.mediaId ?? "") ?? 9999) - (order.get(b.mediaId ?? "") ?? 9999)) || a.brandName.localeCompare(b.brandName));
  return {
    rows: list,
    unmapped: [...unmapped.values()].sort((a, b) => a.source.localeCompare(b.source) || b.count - a.count),
    excluded: raw.excluded.map((x) => ({ ym: x.ym, storeId: x.store_id, storeName: storeMap.get(x.store_id)?.name ?? "" })),
  };
}

// 期間（YYYY-MM・最大24か月）
export function monthsBetween(from: string, to: string): number {
  const ok = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
  if (!ok(from) || !ok(to)) return 0;
  return (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5)) - Number(from.slice(5)) + 1;
}

// 保存に使う名前: すでにある名前 > 対応表（媒体名と同じもの優先） > 媒体名
export function writeName(m: Media, aliases: Alias[]): string {
  const xs = aliases.filter((a) => a.source === "ad" && a.media_id === m.id).map((a) => a.raw);
  return xs.includes(m.name) ? m.name : xs[0] ?? m.name;
}

// ad_sales_save は全項目を上書きするので、今の値に、変えた項目だけを差し替える
export function effectValues(cur: Record<string, unknown> | null, change: Record<string, unknown>) {
  const cols: [string, string][] = [["access", "access_count"], ["netGrp", "net_groups"], ["netPpl", "net_people"], ["tel", "tel_count"],
    ["totGrp", "total_groups"], ["totPpl", "total_people"], ["totSales", "total_sales"], ["fee", "acquisition_fee"]];
  const inKey: Record<string, string> = { access: "access", netGrp: "netGroups", netPpl: "netPeople", tel: "tel" };
  return Object.fromEntries(cols.map(([k, col]) => {
    const c = inKey[k] ? change[inKey[k]] : undefined;
    return [k, String(c === undefined || c === null ? cur?.[col] ?? 0 : c === "" ? 0 : c)];
  }));
}
