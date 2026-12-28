// クーポンの台帳（2026-12-28）。統一の内容 → 媒体ごとの内容 → 今との違い。計算は ../../../media-fields.js（画面と同じファイル）
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb } from "../_shared/gbp.ts";
import { COUPON, emptyU, look, TIME } from "../../../media-fields.js";

const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("cpn db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
// 媒体に自動で入れてよい欄。お店のパソコンの SHOP_COUPON_WRITE と合わせる（本物で試して、よければ増やす）。ぐるなびは 12/28 にうお蔵で試して、社長の了解で全店に開けた（期限はまだ）。食べログの文以外の欄は 12/28 に黒霧屋で試して全店に開けた
export const CAN: Record<string, string[]> = { tabelog: ["show", "host", "content", "terms", "when", "seat", "note", "until", "visit", "renew"], gnavi: ["show", "kind", "time", "content", "c1", "c2", "c3", "c4", "c5"] };
const F = (m: string): any[] => (COUPON as any)[m].fields.filter((f: any) => !f.list);

export function cleanU(v: any) {
  const s = (x: unknown, label: string, max: number) => { const t = String(x ?? "").replace(/[\r\n]+/g, " ").trim(); if ([...t].length > max) bad(`${label}は${max}字までです`); return t; };
  if (!Array.isArray(v?.terms) || v.terms.length > 20) return bad("使える条件の形が正しくありません");
  const u = { ...emptyU(), title: s(v.title, "クーポンの内容", 200), terms: v.terms.map((x: unknown) => s(x, "使える条件", 200)).filter(Boolean), present: s(v.present, "見せるとき・予約の条件", 200), note: s(v.note, "補足", 200),
    time: Object.hasOwn(TIME, String(v.time)) ? v.time : "both", seat: v.seat === true, renew: v.renew === true, until: s(v.until, "期限", 10), sep: v.sep === "／" ? "／" : "/" };
  if (!u.title) bad("クーポンの内容を入れてください");
  if (u.until && !/^\d{4}-\d{2}-\d{2}$/.test(u.until)) bad("期限の日付の形が正しくありません");
  return u;
}
export function cleanOwn(m: string, v: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of F(m)) if (typeof v?.[f.k] === "string") {
    const t = v[f.k].replace(/[\r\n]+/g, " ").trim();
    if (t.length > 500) bad(`${(COUPON as any)[m].name}の${f.label}が長すぎます`);
    out[f.k] = t;
  }
  return out;
}

// そのお店の、台帳・媒体の今・動いている仕事
async function load(sb: Sb, brandId: string) {
  const [accounts, rows, current] = await Promise.all([
    sb.from("crs_media_accounts").select("id,brand_id,media").eq("brand_id", brandId).eq("is_active", true),
    sb.from("shp_coupons").select("id,brand_id,u,media,version,updated_at,sort_order").eq("brand_id", brandId).order("sort_order"),
    sb.from("shp_current").select("brand_id,media,fields,read_at").eq("brand_id", brandId)]).then((xs) => (xs as any[]).map((x) => ck<any>(x))) as any[][];
  const ids = accounts.map((a) => a.id);
  const [jobs, plans] = ids.length ? await Promise.all([
    sb.from("crs_push_jobs").select("account_id,status,changes,result,error,error_kind,created_at,finished_at").eq("kind", "shop_update").neq("status", "cancelled").in("account_id", ids).order("created_at", { ascending: false }).limit(40),
    sb.from("shp_scheduled").select("account_id,run_on,changes").is("queued_at", null).in("account_id", ids).order("run_on")]).then((xs) => (xs as any[]).map((x) => ck<any>(x))) as any[][] : [[], []];
  const media: Record<string, any> = {};
  for (const m of Object.keys(COUPON)) {
    const a = accounts.find((x) => x.media === m); if (!a) continue;
    const cur = current.find((x) => x.media === m), list = Array.isArray(cur?.fields?.coupons) ? cur.fields.coupons : null;
    media[m] = { account: a.id, readAt: cur?.read_at ?? null, ready: !!list && list.every((c: any) => c.f), shape: Array.isArray(cur?.fields?.coupon_shape) ? cur.fields.coupon_shape : [], list: list ?? [],
      jobs: jobs.filter((j) => j.account_id === a.id && Array.isArray(j.changes?.coupons)), plans: plans.filter((p) => p.account_id === a.id && Array.isArray(p.changes?.coupons)) };
  }
  return { rows, media };
}
const setIn = (j: any, id: string) => (j.changes.coupons as any[]).find((x) => String(x.id) === id)?.set ?? null;
// 媒体の今の内容。直している途中の欄は、入れる内容で見せる
function seen(x: any, c: any) {
  const open = x.jobs.filter((j: any) => ["queued", "running"].includes(j.status) && setIn(j, String(c.id))).reverse(), now = Object.assign({}, c.f, ...open.map((j: any) => setIn(j, String(c.id))));
  const last = x.jobs.find((j: any) => setIn(j, String(c.id))), failed = last && (last.status === "failed" || (last.status === "done" && last.result?.verified !== true));
  return { id: String(c.id), no: c.no, now, courses: c.courses ?? [], expired: c.expired === true, busy: open.length > 0, error: failed ? (last.error || "入ったかどうかを確かめられませんでした。媒体の画面を見てください") : "",
    plans: x.plans.flatMap((p: any) => { const set = setIn(p, String(c.id)); return set ? [{ on: p.run_on, set }] : []; }) };
}
export async function couponList(sb: Sb, c: Caller, brandId: string) {
  const { rows, media } = await load(sb, brandId);
  return { canEdit: c.admin, brandId, rows: rows.map((r) => ({ id: r.id, version: r.version, updatedAt: r.updated_at, u: r.u, media: r.media })),
    media: Object.fromEntries(Object.entries(media).map(([m, x]) => [m, { name: (COUPON as any)[m].name, readAt: x.readAt, ready: x.ready, stopped: x.shape, can: CAN[m] ?? [], coupons: x.ready ? x.list.map((y: any) => seen(x, y)) : [] }])) };
}
export async function couponSave(sb: Sb, c: Caller, brandId: string, b: any): Promise<string[]> {
  if (!c.admin) throw new GbpError(403, "クーポンを変えられるのは、社長・本部だけです");
  const { rows, media } = await load(sb, brandId), old = b.id ? rows.find((r) => r.id === b.id) : null;
  if (b.id && (!old || old.version !== b.version)) throw new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");
  const row: any = { u: cleanU(b.u), media: {} }, items: any[] = [], names: string[] = [];
  for (const [m, x] of Object.entries((b.media ?? {}) as Record<string, any>)) {
    if (!Object.hasOwn(media, m)) bad("この媒体とは、まだつながっていません");
    const raw = media[m].ready ? media[m].list.find((y: any) => String(y.id) === String(x?.no)) : null;
    if (!raw) bad(`${(COUPON as any)[m].name}のクーポンが見つかりません。媒体の今の内容を読み直してください`);
    const s = seen(media[m], raw), was = old?.media?.[m]?.no === String(raw.id) ? old.media[m] : null;
    row.media[m] = { no: String(raw.id), own: cleanOwn(m, x.own), vals: was?.vals ?? { ...raw.f }, base: was?.base ?? { ...raw.f } };
    const l: any = look(row, m, s.now);
    row.media[m].vals = l.v;
    for (const f of F(m)) if (f.opts && !f.opts.includes(l.v[f.k]) && l.v[f.k] !== s.now[f.k]) bad(`${(COUPON as any)[m].name}の${f.label}に、選べない物が入っています`);
    if (b.push !== true) continue;
    const keys = l.ch.filter((k: string) => (CAN[m] ?? []).includes(k));
    if (!keys.length) continue;
    if (media[m].shape.length) bad(`${(COUPON as any)[m].name}の編集画面が変わったので、入れるのを止めています`);
    if (l.warn) bad(`${(COUPON as any)[m].name}: ${l.warn}`);
    const ng = l.ng.filter((k: string) => keys.includes(k));
    if (ng.length) bad(`${(COUPON as any)[m].name}の${F(m).find((f) => f.k === ng[0]).label}を直してください（字数が多いか、空です）`);
    const set = Object.fromEntries(keys.map((k: string) => [k, l.v[k]])), exp = Object.fromEntries(keys.map((k: string) => [k, String(raw.f[k] ?? "")]));
    items.push({ account_id: media[m].account, changes: { coupons: [{ id: String(raw.id), set }] }, expected: { coupons: [[{ id: String(raw.id), set: exp }]] }, keep: true });
    names.push((COUPON as any)[m].name);
  }
  if (!Object.keys(row.media).length) bad("媒体のクーポンと結びついていません");
  const r = ck(await sb.rpc("shp_coupon_save", { p_brand: brandId, p_id: old?.id ?? null, p_version: old?.version ?? 0, p_u: row.u, p_media: row.media, p_user: c.id }));
  if (!r) throw new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");
  if (items.length) ck(await sb.rpc("shp_push", { p_items: items, p_user: c.id }));
  return names;
}
