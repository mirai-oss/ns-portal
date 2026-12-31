// 店舗情報の操作の中身（2026-12-26）。index.ts から呼ぶ（テストできるように分けてある）。
// 権限: 見る＝店長（自分の店）・本部・社長（自分の法人）／変える＝本部・社長だけ。判定はすべてここ（サーバー）で行う。
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb, storesWithCorp } from "../_shared/gbp.ts";
import { type Band, compare, COUPON_EDIT, countOf, couponPush, couponView, DAYS, EMPTY_OWN, jobView, letterOf, MEDIA, nameNote, okTime, type Own, planView, PR, pushOf, type Shop } from "./media.ts";
import { couponDelete, couponList, couponSave, couponSort } from "./coupons.ts";
import { googleRead, googleShops } from "./google.ts";
import { menuLink, menuList, menuPush, menuRegister } from "./menus.ts";

const isUuid = (v: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v ?? ""));
const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("shp db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };

const TEXT: [keyof Shop, string, number][] = [["official_name", "正式な店名", 100], ["kana", "ふりがな", 150], ["postal_code", "郵便番号", 8], ["address", "住所", 150], ["building", "ビル名・階", 100],
  ["tel", "電話番号", 13], ["access", "駅からの行き方", 200], ["holiday", "定休日", 100], ["hours_note", "営業時間の補足", 200], ["site_url", "ホームページ", 128]];
const OWN: [keyof Own, string, number][] = [["name", "店名", 100], ["name_before", "店名の上に出る言葉", 100], ["name_after", "店名の下に出る言葉", 100], ["access", "駅からの行き方", 200]];
const text = (v: unknown, label: string, max: number) => {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").trim();
  if (s.length > max) bad(`${label}は${max}字までです`);
  return s;
};
const min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

export function cleanHours(v: unknown): Band[] {
  if (!Array.isArray(v) || v.length > 20) return bad("営業時間の形が正しくありません");
  const out = v.map((x: any, i: number): Band => {
    const at = `営業時間の${i + 1}行目`, days = DAYS.map((d) => d[0]).filter((d) => Array.isArray(x?.days) && x.days.includes(d));
    if (!days.length) bad(`${at}: 曜日を選んでください`);
    const b: Band = { days, open: String(x.open ?? ""), close: String(x.close ?? ""), food: String(x.food ?? ""), drink: String(x.drink ?? ""), name: text(x.name, `${at}の名前`, 20) };
    if (!okTime(b.open) || !okTime(b.close)) bad(`${at}: 時間は 16:00 の形で入れてください（夜0時を過ぎるときは 25:00 の形）`);
    if (min(b.open) >= min(b.close)) bad(`${at}: 閉店が開店より前になっています（夜0時を過ぎるときは 25:00 の形）`);
    for (const k of ["food", "drink"] as const) if (b[k] && (!okTime(b[k]) || min(b[k]) < min(b.open) || min(b[k]) > min(b.close))) bad(`${at}: ラストオーダーが、営業時間の中に入っていません`);
    return b;
  });
  for (const [d, label] of DAYS) {
    const xs = out.filter((b) => b.days.includes(d)).sort((a, b) => min(a.open) - min(b.open));
    for (let i = 1; i < xs.length; i++) if (min(xs[i].open) < min(xs[i - 1].close)) bad(`${label}の営業時間が重なっています`);
  }
  return out;
}
export function cleanShop(p: any): Shop {
  const s: any = Object.fromEntries(TEXT.map(([k, label, max]) => [k, text(p?.[k], label, max)]));
  if (!s.official_name) bad("正式な店名を入れてください");
  if (s.postal_code && !/^\d{3}-\d{4}$/.test(s.postal_code)) bad("郵便番号は 108-0023 の形で入れてください");
  if (s.tel && !/^0\d{1,4}-\d{1,4}-\d{3,4}$/.test(s.tel)) bad("電話番号は 03-1234-5678 の形で入れてください");
  if (s.site_url && !/^https?:\/\/[^\s"'<>]+$/.test(s.site_url)) bad("ホームページは https:// から始まる形で入れてください");
  return { ...s, hours: cleanHours(p?.hours ?? []) };
}
export function cleanOwn(p: any): Record<string, Own> {
  const out: Record<string, Own> = {};
  for (const [m, x] of Object.entries(p ?? {})) {
    if (!Object.hasOwn(MEDIA, m)) bad("この媒体は準備中です");
    out[m] = Object.fromEntries(OWN.map(([k, label, max]) => [k, text((x as any)?.[k], `${MEDIA[m].name}の${label}`, max)])) as Own;
    // 紹介文は、送られてきたときだけ（古い画面のまま保存されても、消さない）
    for (const k of ["pr_title", "pr_body"] as const) if (PR[m] && typeof (x as any)?.[k] === "string") {
      const [label, lo, hi] = PR[m][k], v = text((x as any)[k], `${MEDIA[m].name}の${label}`, 3000), n = countOf(v);
      if (v && (n < lo || n > hi)) bad(`${MEDIA[m].name}の${label}は${lo}字から${hi}字までです（今 ${n}字）`);
      out[m][k] = v;
    }
  }
  return out;
}

const pick = (row: any): Shop => ({ ...Object.fromEntries(TEXT.map(([k]) => [k, row?.[k] ?? ""])), hours: Array.isArray(row?.hours) ? row.hours : [] }) as Shop;
const inIds = async (sb: Sb, table: string, ids: string[]) => ids.length ? ck(await sb.from(table).select("*").in("brand_id", ids)) as any[] : [];
// 媒体ごとの見くらべ。「載せていない」と決めた媒体は出さない
function mediaView(shop: Shop, own: any[], now: any[], off: any[], brandId: string, accounts: any[] = [], jobs: any[] = [], plans: any[] = []) {
  const today = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
  return Object.keys(MEDIA).filter((m) => !off.some((o) => o.brand_id === brandId && o.media === m && o.used === false)).map((m) => {
    const o = own.find((x) => x.brand_id === brandId && x.media === m), cur = now.find((x) => x.brand_id === brandId && x.media === m) ?? null;
    const mine: Own = o ? { name: o.name, name_before: o.name_before, name_after: o.name_after, access: o.access, pr_title: o.pr_title ?? "", pr_body: o.pr_body ?? "" } : { ...EMPTY_OWN };
    const items = compare(m, shop, mine, cur?.fields ?? null);
    const ids = accounts.filter((a) => a.brand_id === brandId && a.media === m).map((a) => a.id), open = openJobs(jobs, ids);
    return { media: m, name: MEDIA[m].name, own: mine, note: nameNote(shop, mine), readAt: cur?.read_at ?? null, items, diff: items.filter((i) => i.state === "diff").length, letter: letterOf(m, shop, items), pr: PR[m] ?? null, raw: rawOf(cur?.fields), coupons: couponView(cur?.fields, today, open), couponEdit: ids.length ? COUPON_EDIT[m] ?? null : null,
      plans: planView(plans.filter((p) => accounts.some((a) => a.id === p.account_id && a.brand_id === brandId && a.media === m)), cur?.fields),
      linked: accounts.some((a) => a.brand_id === brandId && a.media === m), job: jobView(jobs.find((j) => accounts.some((a) => a.id === j.account_id && a.brand_id === brandId && a.media === m))) };
  });
}

// 媒体の今の内容（画面で、打ちながら比べるため）。クーポンとメニューは別の画面で扱う
const rawOf = (f: any) => f ? Object.fromEntries(Object.entries(f).filter(([k]) => !k.startsWith("coupon") && k !== "menus")) : null;
const openJobs = (jobs: any[], ids: string[]) => jobs.filter((j) => ids.includes(j.account_id) && ["queued", "running"].includes(j.status)).reverse(); // 新しい順に来るので、古い順に
const jobsOf = async (sb: Sb, accounts: any[]) => accounts.length ? ck(await sb.from("crs_push_jobs").select("account_id,status,changes,result,error,error_kind,created_at,started_at,finished_at").eq("kind", "shop_update").neq("status", "cancelled")
  .in("account_id", accounts.map((a) => a.id)).order("created_at", { ascending: false }).limit(20)) as any[] : [];
// クーポンを1枚直す（書いてあるのは文だけ。足す・消すは、まだしない）
async function pushCoupon(sb: Sb, c: Caller, brandId: string, b: any): Promise<string[]> {
  const media = String(b.media ?? "");
  if (!Object.hasOwn(COUPON_EDIT, media)) bad("この媒体のクーポンは、まだ画面から直せません");
  const accounts = await accountsOf(sb, brandId), account = accounts.find((a) => a.media === media);
  if (!account) bad(`${MEDIA[media].name}と、まだつながっていません`);
  const [now, jobs] = [await inIds(sb, "shp_current", [brandId]), await jobsOf(sb, [account])];
  const fields = now.find((x) => x.media === media)?.fields, raw = (fields?.coupons ?? []).find((x: any) => String(x.id) === String(b.couponId));
  if (!raw) bad("このクーポンが見つかりません。媒体の今の内容を読み直してください");
  const x = couponPush(media, raw, couponView(fields, "", openJobs(jobs, [account.id]))!.find((y) => String(y.id) === String(b.couponId))!, b.set);
  if (typeof x === "string") bad(x);
  if (!x) return [];
  ck(await sb.rpc("shp_push", { p_items: [{ account_id: account.id, ...x as any, keep: true }], p_user: c.id }));
  return [MEDIA[media].name];
}

const accountsOf = async (sb: Sb, brandId: string) => ck(await sb.from("crs_media_accounts").select("id,brand_id,media").eq("brand_id", brandId).eq("is_active", true)) as any[];
// 登録と違う所を、媒体に入れる仕事にする（自動で直せる項目だけ）。戻り値は、頼んだ媒体
async function push(sb: Sb, c: Caller, brandId: string, only: string | null, keys: Record<string, string[]> | null = null): Promise<string[]> {
  const [shops, own, now, off] = await Promise.all(["shp_shops", "shp_media", "shp_current", "crs_media_unused"].map((t) => inIds(sb, t, [brandId])));
  if (!shops[0]) return [];
  const shop = pick(shops[0]), items: any[] = [], names: string[] = [];
  for (const a of await accountsOf(sb, brandId)) {
    if (!Object.hasOwn(MEDIA, a.media) || (only && a.media !== only) || (keys && !keys[a.media]?.length) || off.some((o) => o.media === a.media && o.used === false) || names.includes(MEDIA[a.media].name)) continue;
    const o = own.find((x) => x.media === a.media), x = pushOf(a.media, shop, o ?? EMPTY_OWN, now.find((y) => y.media === a.media)?.fields ?? null, keys?.[a.media]);
    if (x) { items.push({ account_id: a.id, ...x, ...(keys ? { keep: true } : {}) }); names.push(MEDIA[a.media].name); }
  }
  if (items.length) ck(await sb.rpc("shp_push", { p_items: items, p_user: c.id }));
  return names;
}

// 画面で印を付けた欄だけ { 媒体: [欄] }。形が違えば null（全部）
const keysOf = (v: any): Record<string, string[]> | null => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).filter(([m, x]) => Object.hasOwn(MEDIA, m) && Array.isArray(x)).map(([m, x]) => [m, (x as any[]).map(String)])) : null;

export async function handle(sb: Sb, c: Caller, b: any): Promise<unknown> {
  const stores = await storesWithCorp(sb), mine = stores.filter((s) => c.storeIds.includes(s.id));
  const brands = (mine.length ? ck(await sb.from("shukyaku_brands").select("id,store_id,name,customer_name,sort_order,is_active").in("store_id", mine.map((s) => s.id))) as any[] : []).filter((x) => x.is_active);
  const storeOf = (id: string) => mine.find((s) => s.id === id)!;
  switch (b.action) {
    case "list": {
      const ids = brands.map((x) => x.id);
      const [shops, own, now, off] = await Promise.all(["shp_shops", "shp_media", "shp_current", "crs_media_unused"].map((t) => inIds(sb, t, ids)));
      brands.sort((x, y) => storeOf(x.store_id).sortOrder - storeOf(y.store_id).sortOrder || x.sort_order - y.sort_order);
      return { canEdit: c.admin, shops: brands.map((x) => {
        const row = shops.find((s) => s.brand_id === x.id), shop = pick(row);
        return { brandId: x.id, storeId: x.store_id, corporationId: storeOf(x.store_id).corporationId, name: shop.official_name || x.customer_name || x.name, saved: !!row,
          empty: TEXT.filter(([k]) => ["address", "tel", "access", "site_url"].includes(k) && !shop[k]).map(([, label]) => label).concat(shop.hours.length ? [] : ["営業時間"]),
          media: row ? mediaView(shop, own, now, off, x.id).map((m) => ({ media: m.media, name: m.name, diff: m.diff, read: !!m.readAt })) : [] };
      }) };
    }
    case "coupons": case "couponSave": case "couponDelete": case "couponSort": { // クーポンの画面（coupons.html）
      const brand = isUuid(b.brandId) ? brands.find((x) => x.id === b.brandId) : null;
      if (!brand) throw new GbpError(403, "このお店は操作できません");
      if (b.id && !isUuid(b.id)) bad("クーポンの番号が正しくありません");
      const act = { couponSave, couponDelete, couponSort }[b.action as string], pushed = act ? await act(sb, c, brand.id, b) : [];
      return { ...await couponList(sb, c, brand.id), pushed };
    }
    case "menus": case "menuLink": case "menuPush": case "menuRegister": { // メニューの画面（menus.html）
      let done: any = { pushed: [] };
      if (b.action === "menuRegister") await menuRegister(sb, c);
      else if (b.action !== "menus") {
        const brand = isUuid(b.brandId) ? brands.find((x) => x.id === b.brandId) : null;
        if (!brand) throw new GbpError(403, "このお店は操作できません");
        if (b.action === "menuLink") await menuLink(sb, c, brand, b); else done = await menuPush(sb, c, brand, b);
      }
      brands.sort((x, y) => storeOf(x.store_id).sortOrder - storeOf(y.store_id).sortOrder || x.sort_order - y.sort_order);
      return { ...await menuList(sb, c, brands, (id) => storeOf(id).corporationId, b.action === "menus"), ...done };
    }
    case "get": case "save": case "push": case "coupon": case "read": {
      const brand = isUuid(b.brandId) ? brands.find((x) => x.id === b.brandId) : null;
      if (!brand) throw new GbpError(403, "このお店は操作できません");
      let pushed: string[] = [];
      if (b.action === "push" || b.action === "coupon" || b.action === "read") {
        if (!c.admin) throw new GbpError(403, "媒体に入れられるのは、社長・本部だけです");
        if (b.action === "push") pushed = await push(sb, c, brand.id, Object.hasOwn(MEDIA, String(b.media)) ? b.media : null, keysOf(b.keys));
        else if (b.action === "coupon") pushed = await pushCoupon(sb, c, brand.id, b);
        else ck(await sb.rpc("shp_request_read", { p_accounts: (await accountsOf(sb, brand.id)).map((a) => a.id), p_user: c.id }));
        if (b.action === "read") await googleRead(sb, await googleShops(sb, [brand.id]));
      }
      if (b.action === "save") {
        if (!c.admin) throw new GbpError(403, "店舗情報を変えられるのは、社長・本部だけです");
        if (!Number.isInteger(b.version) || b.version < 0) bad("読み直してから、もう一度保存してください");
        const v = ck(await sb.rpc("shp_save", { p_brand: brand.id, p_version: b.version, p_shop: cleanShop(b.shop), p_media: cleanOwn(b.media), p_user: c.id }));
        if (v === null) throw new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");
        if (b.push === true || keysOf(b.push)) pushed = await push(sb, c, brand.id, null, keysOf(b.push));
      }
      const [shops, own, now, off] = await Promise.all(["shp_shops", "shp_media", "shp_current", "crs_media_unused"].map((t) => inIds(sb, t, [brand.id])));
      const accounts = await accountsOf(sb, brand.id);
      const jobs = await jobsOf(sb, accounts);
      const plans = accounts.length ? ck(await sb.from("shp_scheduled").select("account_id,run_on,changes,note").is("queued_at", null).in("account_id", accounts.map((a) => a.id)).order("run_on")) as any[] : [];
      const logs = ck(await sb.from("shp_log").select("at,by_user,before,after").eq("brand_id", brand.id).order("at", { ascending: false }).limit(10)) as any[];
      const by = [...new Set(logs.map((l) => l.by_user).filter(Boolean))], names = by.length ? ck(await sb.from("users").select("id,name").in("id", by)) as any[] : [];
      const row = shops[0], shop = row ? pick(row) : { ...pick(null), official_name: brand.customer_name || brand.name };
      return { canEdit: c.admin, brandId: brand.id, storeName: storeOf(brand.store_id).name, pushed, version: row?.version ?? 0, updatedAt: row?.updated_at ?? null, shop,
        media: mediaView(shop, own, now, off, brand.id, accounts, jobs, plans),
        logs: logs.map((l) => ({ at: l.at, by: names.find((n) => n.id === l.by_user)?.name ?? "", labels: TEXT.filter(([k]) => (l.before?.shop?.[k] ?? "") !== (l.after?.shop?.[k] ?? "")).map(([, label]) => label)
          .concat(JSON.stringify(l.before?.shop?.hours ?? []) !== JSON.stringify(l.after?.shop?.hours ?? []) ? ["営業時間"] : [], JSON.stringify(l.before?.media ?? {}) !== JSON.stringify(l.after?.media ?? {}) ? ["媒体ごとの店名・紹介文など"] : []) })) };
    }
    default: return bad("知らない操作です");
  }
}
