// クーポンの台帳（2026-12-28）。統一の内容 → 媒体ごとの内容 → 今との違い。計算は ../../../media-fields.js（画面と同じファイル）
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb } from "../_shared/gbp.ts";
import { COUPON, emptyU, idsIn, look, picksOf, TIME } from "../../../media-fields.js";

const bad = (msg: string): never => { throw new GbpError(400, msg); };
const ck = <T>(r: { data: T; error: any }): T => { if (r.error) { console.error("cpn db", r.error.code); throw new GbpError(500, "保存・読み込みに失敗しました"); } return r.data; };
// 媒体に自動で入れてよい欄。お店のパソコンの SHOP_COUPON_WRITE と合わせる（本物で試して、よければ増やす）。ぐるなびは 12/28 にうお蔵で試して、社長の了解で全店に開けた。食べログの文以外の欄は 12/28 に黒霧屋で試して全店に開けた
export const CAN: Record<string, string[]> = { tabelog: ["show", "host", "content", "terms", "when", "seat", "note", "until", "visit", "renew", "courses"], gnavi: ["show", "kind", "time", "content", "c1", "c2", "c3", "c4", "c5", "renew", "start", "until", "courses"], retty: ["show", "content", "note", "terms", "caution", "until", "type", "seat", "courses"] }; // Retty は 12/29 に匠味 新横浜とうお蔵で試して、社長の了解で開けた
// 新しく作る（new）・消す（del）・並べ替える（order）を、画面から頼める媒体。お店のパソコンの SHOP_COUPON_OPS と合わせる。12/28 に食べログ 黒霧屋・ぐるなび 匠味 川崎で試して、社長の了解で全店に開けた。止めるときは空にする
export const OPS: Record<string, string[]> = { tabelog: ["new", "del", "order"], gnavi: ["new", "del", "order"], retty: ["new", "del", "order"] };
const F = (m: string): any[] => (COUPON as any)[m].fields.filter((f: any) => !f.list);

export function cleanU(v: any) {
  const s = (x: unknown, label: string, max: number) => { const t = String(x ?? "").replace(/[\r\n]+/g, " ").trim(); if ([...t].length > max) bad(`${label}は${max}字までです`); return t; };
  if (!Array.isArray(v?.terms) || v.terms.length > 20) return bad("使える条件の形が正しくありません");
  if (v.courses !== undefined && (!Array.isArray(v.courses) || v.courses.length > 100 || new Set(v.courses).size !== v.courses.length || !v.courses.every((x: unknown) => /^[0-9a-f-]{36}$/.test(String(x))))) return bad("使えるコースの形が正しくありません");
  const u: any = { ...emptyU(), title: s(v.title, "クーポンの内容", 200), terms: v.terms.map((x: unknown) => s(x, "使える条件", 200)).filter(Boolean), present: s(v.present, "見せるとき・予約の条件", 200), note: s(v.note, "補足", 200),
    time: Object.hasOwn(TIME, String(v.time)) ? v.time : "both", seat: v.seat === true, renew: v.renew === true, until: s(v.until, "期限", 10), sep: v.sep === "／" ? "／" : "/" };
  if (v.courses) u.courses = v.courses; // 無ければ「媒体ごとの今の設定のまま」
  if (!u.title) bad("クーポンの内容を入れてください");
  if (u.until && !/^\d{4}-\d{2}-\d{2}$/.test(u.until)) bad("期限の日付の形が正しくありません");
  return u;
}
export function cleanOwn(m: string, v: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of F(m)) if (typeof v?.[f.k] === "string") {
    const t = v[f.k].replace(/[\r\n]+/g, " ").trim();
    if (f.pick && !/^(\d{1,12}(,\d{1,12})*)?$/.test(t)) bad(`${(COUPON as any)[m].name}の使えるコースの形が正しくありません`);
    if (t.length > (f.pick ? 1400 : 500)) bad(`${(COUPON as any)[m].name}の${f.label}が長すぎます`);
    out[f.k] = t;
  }
  return out;
}

const today = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
// 選べるコース（media-fields.js の px）。コース管理の台帳と、コース管理が読んだ媒体の今のコース
async function loadPicks(sb: Sb, brandId: string, accounts: any[]) {
  if (!accounts.length) return { courses: [], media: {} };
  const [all, seen] = await Promise.all([
    sb.from("crs_courses").select("id,name,price_in,family_id,apply_from,apply_to,sort_order,crs_media_listings(media,media_course_id,removed_at)").eq("brand_id", brandId).eq("status", "active").order("sort_order"),
    sb.from("crs_media_current").select("account_id,media_course_id,listed,title:fields->>title,name:fields->>COURSE_NAME,rname:fields->>course_name,net:fields->>yoyaku_accept_flag").in("account_id", accounts.map((a) => a.id))]).then((xs) => (xs as any[]).map((x) => ck<any>(x))) as any[][];
  const t = today(), fam = new Map<string, any>();
  // 同じコースの今月分と来月分は1つに。今の分を先に使う
  for (const c of all.filter((x) => !x.apply_to || x.apply_to >= t).sort((a, b) => Number((a.apply_from ?? "") > t) - Number((b.apply_from ?? "") > t))) {
    const key = c.family_id ?? c.id; if (fam.has(key)) continue;
    fam.set(key, { key, name: c.name, price: c.price_in, sort: c.sort_order ?? 0, ids: Object.fromEntries((c.crs_media_listings ?? []).filter((l: any) => l.media_course_id && !l.removed_at && accounts.some((a) => a.media === l.media)).map((l: any) => [l.media, String(l.media_course_id)])) });
  }
  const courses = [...fam.values()].filter((c) => Object.keys(c.ids).length).sort((a, b) => a.sort - b.sort).map(({ sort: _, ...c }) => c), rank = (m: string, id: string) => { const i = courses.findIndex((c) => c.ids[m] === id); return i < 0 ? 999 : i; };
  return { courses, media: Object.fromEntries(accounts.map((a) => [a.media, seen.filter((x) => x.account_id === a.id).map((x) => ({ id: String(x.media_course_id), name: x.title || x.name || x.rname || "", ok: x.listed === true && (a.media !== "tabelog" || x.net === "1") })) // 食べログは、ネット予約を受けるコースだけ選べる
    .sort((x, y) => rank(a.media, x.id) - rank(a.media, y.id))])) };
}
// そのお店の、台帳・媒体の今・動いている仕事
async function load(sb: Sb, brandId: string) {
  const [accounts, rows, current] = await Promise.all([
    sb.from("crs_media_accounts").select("id,brand_id,media").eq("brand_id", brandId).eq("is_active", true),
    sb.from("shp_coupons").select("id,brand_id,u,media,version,updated_at,sort_order").eq("brand_id", brandId).order("sort_order"),
    sb.from("shp_current").select("brand_id,media,fields,read_at").eq("brand_id", brandId)]).then((xs) => (xs as any[]).map((x) => ck<any>(x))) as any[][];
  const ids = accounts.map((a) => a.id), px: any = await loadPicks(sb, brandId, accounts.filter((a) => Object.hasOwn(COUPON, a.media)));
  const [jobs, plans] = ids.length ? await Promise.all([
    sb.from("crs_push_jobs").select("account_id,kind,status,changes,expected,result,error,error_kind,created_at,finished_at").in("kind", ["shop_update", "shop_coupon"]).neq("status", "cancelled").in("account_id", ids).order("created_at", { ascending: false }).limit(60),
    sb.from("shp_scheduled").select("account_id,run_on,changes").is("queued_at", null).in("account_id", ids).order("run_on")]).then((xs) => (xs as any[]).map((x) => ck<any>(x))) as any[][] : [[], []];
  const media: Record<string, any> = {};
  for (const m of Object.keys(COUPON)) {
    const a = accounts.find((x) => x.media === m); if (!a) continue;
    const cur = current.find((x) => x.media === m), raws = Array.isArray(cur?.fields?.coupons) ? cur.fields.coupons : null;
    // 選んであるコースを、ほかの欄と同じ形にする（前に読んだ分には、番号だけの欄が無い）
    const list = raws?.map((x: any) => x.f && x.f.courses === undefined && Array.isArray(x.courses) ? { ...x, f: { ...x.f, courses: picksOf(m, x.courses.map((y: any) => y[0])) } } : x) ?? null;
    media[m] = { account: a.id, readAt: cur?.read_at ?? null, ready: !!list && list.every((c: any) => c.f), shape: Array.isArray(cur?.fields?.coupon_shape) ? cur.fields.coupon_shape : [], list: list ?? [],
      jobs: jobs.filter((j) => j.account_id === a.id && j.kind === "shop_update" && Array.isArray(j.changes?.coupons)), ops: jobs.filter((j) => j.account_id === a.id && j.kind === "shop_coupon"), plans: plans.filter((p) => p.account_id === a.id && Array.isArray(p.changes?.coupons)) };
  }
  return { rows, media, px };
}
const isOpen = (j: any) => ["queued", "running"].includes(j.status);
// いちばん新しい仕事の様子。失敗は、次に頼むまで（並べ替えと削除は、1日だけ）見せる
function opView(x: any, hit: (ch: any) => boolean, day = true) {
  const j = x.ops.find((y: any) => hit(y.changes ?? {}));
  if (!j) return { busy: false, error: "" };
  const ng = j.status === "failed" || (j.status === "done" && j.result?.verified !== true), old = day && Date.now() - Date.parse(j.finished_at ?? j.created_at) > 864e5;
  return { busy: isOpen(j), error: ng && !old ? j.error || "そのとおりになったかを確かめられませんでした。媒体の画面を見てください" : "" };
}
const setIn = (j: any, id: string) => (j.changes.coupons as any[]).find((x) => String(x.id) === id)?.set ?? null;
// 媒体の今の内容。直している途中の欄は、入れる内容で見せる
function seen(x: any, c: any) {
  const open = x.jobs.filter((j: any) => isOpen(j) && setIn(j, String(c.id))).reverse(), now = Object.assign({}, c.f, ...open.map((j: any) => setIn(j, String(c.id))));
  const last = x.jobs.find((j: any) => setIn(j, String(c.id))), failed = last && (last.status === "failed" || (last.status === "done" && last.result?.verified !== true));
  return { id: String(c.id), no: c.no, now, courses: c.courses ?? [], shown: c.shown !== false, expired: c.expired === true, gone: opView(x, (ch) => ch.op === "del" && ch.id === String(c.id)), busy: open.length > 0, error: failed ? (last.error || "入ったかどうかを確かめられませんでした。媒体の画面を見てください") : "",
    plans: x.plans.flatMap((p: any) => { const set = setIn(p, String(c.id)); return set ? [{ on: p.run_on, set }] : []; }) };
}
export async function couponList(sb: Sb, c: Caller, brandId: string) {
  const { rows, media, px } = await load(sb, brandId);
  return { canEdit: c.admin, brandId, picks: px, rows: rows.map((r) => ({ id: r.id, version: r.version, updatedAt: r.updated_at, u: r.u, media: r.media,
    making: Object.fromEntries(Object.keys(r.media).filter((m) => !r.media[m].no && media[m]).map((m) => [m, opView(media[m], (ch) => ch.op === "new" && ch.ref === r.id, false)])) })),
    media: Object.fromEntries(Object.entries(media).map(([m, x]) => [m, { name: (COUPON as any)[m].name, readAt: x.readAt, ready: x.ready, stopped: x.shape, can: CAN[m] ?? [], ops: OPS[m] ?? [], sort: opView(x, (ch) => ch.op === "order"), working: x.ops.some(isOpen), coupons: x.ready ? x.list.map((y: any) => seen(x, y)) : [] }])) };
}
export async function couponSave(sb: Sb, c: Caller, brandId: string, b: any): Promise<string[]> {
  admin(c);
  const { rows, media, px } = await load(sb, brandId), old = b.id ? rows.find((r) => r.id === b.id) : null;
  if (b.id && (!old || old.version !== b.version)) throw new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");
  const row: any = { u: cleanU(b.u), media: {} }, items: any[] = [], names: string[] = [], adds: any[] = [];
  for (const [m, x] of Object.entries((b.media ?? {}) as Record<string, any>)) {
    if (!Object.hasOwn(media, m)) bad("この媒体とは、まだつながっていません");
    if (!String(x?.no ?? "")) { const add = addNew(media[m], m, row, x, old, b.push === true, px); if (add) adds.push(add); continue; }
    const raw = media[m].ready ? media[m].list.find((y: any) => String(y.id) === String(x?.no)) : null;
    if (!raw) bad(`${(COUPON as any)[m].name}のクーポンが見つかりません。媒体の今の内容を読み直してください`);
    const s = seen(media[m], raw), was = old?.media?.[m]?.no === String(raw.id) ? old.media[m] : null;
    if (b.push === true && s.gone.busy) bad(`${(COUPON as any)[m].name}から消している途中です。終わってから直してください`);
    row.media[m] = { no: String(raw.id), own: cleanOwn(m, x.own), vals: was?.vals ?? { ...raw.f }, base: was?.base ?? { ...raw.f } };
    const l: any = look(row, m, s.now, px);
    okPicks(m, l.v, s.now, px);
    row.media[m].vals = l.v;
    for (const f of F(m)) if (f.opts && !f.opts.includes(l.v[f.k]) && l.v[f.k] !== s.now[f.k]) bad(`${(COUPON as any)[m].name}の${f.label}に、選べない物が入っています`);
    if (b.push !== true) continue;
    const keys = l.ch.filter((k: string) => (CAN[m] ?? []).includes(k));
    if (!keys.length) continue;
    if (media[m].shape.length) bad(`${(COUPON as any)[m].name}の編集画面が変わったので、入れるのを止めています`);
    if (l.warn) bad(`${(COUPON as any)[m].name}: ${l.warn}`);
    const ng = l.ng.filter((k: string) => keys.includes(k));
    if (ng.length) bad(`${(COUPON as any)[m].name}の${F(m).find((f) => f.k === ng[0]).label}を直してください（字数が多いか、空です）`);
    const set = Object.fromEntries(keys.map((k: string) => [k, l.v[k]])), seenKeys = keys.filter((k: string) => { const f = F(m).find((y) => y.k === k); return !f.auto?.(raw.f) && !f.hide?.(raw.f); }), // 媒体が自分で延ばす日付は、見ていた日と違ってよい
      exp = Object.fromEntries(seenKeys.map((k: string) => [k, String(raw.f[k] ?? "")]));
    items.push({ account_id: media[m].account, changes: { coupons: [{ id: String(raw.id), set }] }, expected: { coupons: [[{ id: String(raw.id), set: exp }]] }, keep: true });
    names.push((COUPON as any)[m].name);
  }
  if (!Object.keys(row.media).length) bad("媒体のクーポンと結びついていません");
  const r = ck(await sb.rpc("shp_coupon_save", { p_brand: brandId, p_id: old?.id ?? null, p_version: old?.version ?? 0, p_u: row.u, p_media: row.media, p_user: c.id }));
  if (!r) throw new GbpError(409, "ほかの人が先に直しました。読み直してから、もう一度直してください", "conflict");
  if (items.length) ck(await sb.rpc("shp_push", { p_items: items, p_user: c.id }));
  for (const a of adds) if (ck(await sb.rpc("shp_coupon_op", { p_account: a.account, p_changes: { op: "new", ref: (r as any).id, set: a.set }, p_expected: { ids: a.ids }, p_user: c.id }))) names.push(a.name);
  return names;
}
// 知らないコースを選んでいないか（今選んであるコースは、そのまま残してよい）
function okPicks(m: string, v: any, now: any, px: any) {
  const had = idsIn(now?.courses), ok = new Set((px.media[m] ?? []).filter((x: any) => x.ok).map((x: any) => x.id)), ids = idsIn(v.courses);
  if (new Set(ids).size !== ids.length || ids.some((i) => !had.includes(i) && !ok.has(i))) bad(`${(COUPON as any)[m].name}の使えるコースに、選べないコースが入っています。読み直してから、もう一度選んでください`);
}
// まだその媒体に出していないクーポン。push なら、新しく作る仕事の中身を返す
function addNew(x: any, m: string, row: any, v: any, old: any, push: boolean, px: any) {
  const d = (COUPON as any)[m], was = old?.media?.[m], kept = was && !was.no, open = kept && x.ops.some((j: any) => isOpen(j) && j.changes?.op === "new" && j.changes.ref === old.id);
  if (!(OPS[m] ?? []).includes("new") && !kept) bad(`${d.name}に新しく出すのは、まだ準備中です`);
  row.media[m] = { no: "", own: cleanOwn(m, v.own), vals: {}, base: {} };
  const l: any = look(row, m, undefined, px);
  okPicks(m, l.v, undefined, px);
  row.media[m].vals = l.v;
  for (const f of F(m)) if (f.opts && !f.hide?.(l.v) && !f.opts.includes(l.v[f.k])) bad(`${d.name}の${f.label}を選んでください`);
  if (!push || open) return null;
  if (!(OPS[m] ?? []).includes("new")) return null;
  if (!x.ready) bad(`${d.name}の今の内容を、まだ読めていません。「媒体の今の内容を読み直す」を押してください`);
  if (x.shape.length) bad(`${d.name}の編集画面が変わったので、入れるのを止めています`);
  if (l.warn) bad(`${d.name}: ${l.warn}`);
  if (l.ng.length) bad(`${d.name}の${F(m).find((f) => f.k === l.ng[0]).label}を直してください（字数が多いか、空です）`);
  if (x.list.length >= d.most) bad(`${d.name}のクーポンは${d.most}枚までです。先に1枚消してください`);
  if (d.seen && l.v.show === "表示" && x.list.filter((c: any) => c.shown && !c.expired).length >= d.seen) bad(`${d.name}でお客様に見せられるのは${d.seen}枚までです。先に1枚「非表示」にしてください`);
  // 前の仕事が途中で終わっていたら、そのときの番号のまま頼む（もう作れていたら、2枚目を作らない）
  const last = kept ? x.ops.find((j: any) => j.changes?.op === "new" && j.changes.ref === old.id && Array.isArray(j.expected?.ids)) : null;
  return { account: x.account, name: d.name, ids: last?.expected.ids ?? x.list.map((c: any) => String(c.id)), set: Object.fromEntries(l.ch.filter((k: string) => k !== "courses" || (CAN[m] ?? []).includes(k)).map((k: string) => [k, l.v[k]])) };
}
const admin = (c: Caller) => { if (!c.admin) throw new GbpError(403, "クーポンを変えられるのは、社長・本部だけです"); };
// 媒体から消す。items = [{ m, no }]。まだどこにも出していない行は、id だけで台帳から消す
export async function couponDelete(sb: Sb, c: Caller, brandId: string, b: any): Promise<string[]> {
  admin(c);
  const { rows, media } = await load(sb, brandId), items = Array.isArray(b.items) ? b.items : [], go: any[] = [];
  if (!items.length) {
    const r = rows.find((x) => x.id === b.id);
    if (!r) bad("消す媒体を選んでください");
    if (ck(await sb.rpc("shp_coupon_forget", { p_brand: brandId, p_id: r.id, p_user: c.id })) !== true) bad("媒体に出ているか、出している途中なので、消せませんでした。読み直してください");
    return [];
  }
  for (const it of items) {
    const m = String(it?.m), x = Object.hasOwn(media, m) ? media[m] : null, d = (COUPON as any)[m];
    if (!x || !(OPS[m] ?? []).includes("del")) bad(`${d?.name ?? "この媒体"}のクーポンを消すのは、まだ準備中です`);
    const raw = x.ready ? x.list.find((y: any) => String(y.id) === String(it.no)) : null;
    if (!raw) bad(`${d.name}のクーポンが見つかりません。読み直してください`);
    if (x.shape.length) bad(`${d.name}の画面が変わったので、止めています`);
    const s = seen(x, raw);
    if (s.busy || s.gone.busy) bad(`${d.name}は、いま変更中です。終わってから消してください`);
    go.push({ name: d.name, account: x.account, id: String(raw.id), f: raw.f });
  }
  const names: string[] = [];
  for (const g of go) if (ck(await sb.rpc("shp_coupon_op", { p_account: g.account, p_changes: { op: "del", id: g.id }, p_expected: { f: [g.f] }, p_user: c.id }))) names.push(g.name);
  if (!names.length) throw new GbpError(409, "ほかの変更が入っている途中です。終わってから、もう一度押してください", "conflict");
  return names;
}
// 並べ替え。ids = 台帳の順（無ければ変えない）、orders = { 媒体: { ids: 新しい順, was: 見ていた順 } }
export async function couponSort(sb: Sb, c: Caller, brandId: string, b: any): Promise<string[]> {
  admin(c);
  const { media } = await load(sb, brandId), go: any[] = [], strs = (v: any) => Array.isArray(v) && v.length <= 50 ? v.map(String) : bad("順番の形が正しくありません") as never;
  for (const [m, o] of Object.entries((b.orders ?? {}) as Record<string, any>)) {
    const x = Object.hasOwn(media, m) ? media[m] : null, d = (COUPON as any)[m];
    if (!x || !(OPS[m] ?? []).includes("order")) bad(`${d?.name ?? "この媒体"}の並べ替えは、まだ準備中です`);
    const ids: string[] = strs(o?.ids), was: string[] = strs(o?.was), cur = x.list.map((y: any) => String(y.id));
    if (!x.ready || was.join() !== cur.join()) throw new GbpError(409, `${d.name}の順番が、先に変わっていました。読み直してから、もう一度並べ替えてください`, "conflict");
    if (new Set(ids).size !== ids.length || [...ids].sort().join() !== [...cur].sort().join()) bad("順番の形が正しくありません");
    if (ids.join() !== cur.join()) go.push({ name: d.name, account: x.account, ids, was });
  }
  if (b.ids !== undefined) {
    const ids = strs(b.ids);
    if (!ids.every((x: string) => /^[0-9a-f-]{36}$/.test(x)) || ck(await sb.rpc("shp_coupon_sort", { p_brand: brandId, p_ids: ids })) !== true) throw new GbpError(409, "クーポンの数が、先に変わっていました。読み直してから、もう一度並べ替えてください", "conflict");
  }
  const names: string[] = [];
  for (const g of go) if (ck(await sb.rpc("shp_coupon_op", { p_account: g.account, p_changes: { op: "order", ids: g.ids }, p_expected: { ids: g.was }, p_user: c.id }))) names.push(g.name);
  if (go.length && names.length < go.length) throw new GbpError(409, `${go.filter((g) => !names.includes(g.name)).map((g) => g.name).join("・")}は、ほかの変更が入っている途中です。終わってから、もう一度押してください`, "conflict");
  return names;
}
