// 現場の画面の中身。決まり: 予約の元の行は書き換えない／お客様の名前は名字だけ・電話番号やメモの本文は返さない／店の外は見せない
// deno-lint-ignore-file no-explicit-any
import { type Caller, GbpError, type Sb, sha256Hex } from "../_shared/gbp.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (m: string, code = "input", status = 400): never => { throw new GbpError(status, m, code); };
const uuid = (v: any, what: string): string => UUID.test(String(v ?? "")) ? String(v).toLowerCase() : bad(`${what}が正しくありません`);
const text = (v: any, max: number): string => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
function rows(r: { data: any; error: any }): any[] { if (r.error) { console.error("floor", r.error.code); throw new Error("db"); } return r.data ?? []; }
function rpc(r: { data: any; error: any }): any {
  if (!r.error) return r.data;
  const m = String(r.error.message ?? "");
  if (/flr: too_many/.test(m)) bad("間違いが続いたので、10分ほど待ってからやり直してください", "too_many", 429);
  if (/flr: course/.test(m)) bad("そのコースは、この店にありません");
  if (/flr: (visit|id)/.test(m)) bad("その席は見つかりません", "conflict", 409);
  console.error("floor rpc", r.error.code); throw new Error("db");
}

/* ---- 日と時刻 ---- */
export const businessDate = (now: Date): string => new Date(now.getTime() + 4 * 36e5).toISOString().slice(0, 10); // 日本時間の朝5時で切り替わる
// 端末が押した時刻。電波が切れて後から届く分を考え、2日前まで・今より先は今にする
export function pressedAt(v: any, now: Date): string {
  const t = Date.parse(String(v ?? ""));
  if (!Number.isFinite(t) || t > now.getTime()) return now.toISOString();
  return t < now.getTime() - 2 * 864e5 ? bad("古すぎる記録なので、保存できませんでした") : new Date(t).toISOString();
}

/* ---- 予約 ---- */
export const surname = (v: any): string | null => { const p = String(v ?? "").trim().split(/[\s　]+/).filter(Boolean); return p.length >= 2 ? p[0].slice(0, 12) : null; };
export const nameKey = (v: any): string => String(v ?? "").normalize("NFKC").replace(/\s+/g, "").slice(0, 200);
const SEAT = /^お?席のみ/;
const FLAGS: [string, RegExp][] = [["アレルギー", /アレルギ|ｱﾚﾙｷﾞ|allerg/i], ["食べられない物", /苦手|食べられ|食べれな|NG|抜き|不可/i], ["記念日", /誕生|記念|お祝い|バースデ|birthday/i], ["お子様", /子供|子ども|お子|ベビー|幼児/], ["車いす", /車椅子|車いす/]];
export const flagsOf = (...xs: any[]): string[] => { const s = xs.map((x) => String(x ?? "")).join("\n").normalize("NFKC"); return FLAGS.filter(([, re]) => re.test(s)).map(([n]) => n); };
export const refOf = (r: any): Promise<string> => sha256Hex(`${r.source}|${r.store_account}|${r.reservation_key}`);

export type Book = { courses: any[]; titles: Map<string, string | null>; learned: Map<string, string | null> };
const dishKey = (c: any) => JSON.stringify(c.dishes.map((d: any) => nameKey(d.name)));
// 予約に書かれたコース名 → 台帳のコース。1つに決まらなければ現場で選ぶ（ask）
export function matchCourse(raw: any, k: Book): { course_id: string | null; match: string; count_differs: boolean } {
  const key = nameKey(raw), out = (id: string | null, match: string) => {
    const c = id && k.courses.find((x) => x.id === id), n = /全?(\d{1,2})品/.exec(key)?.[1];
    return { course_id: c ? id : null, match, count_differs: !!(c && n && c.dishes.length && Number(n) !== c.dishes.length) };
  };
  if (!key) return out(null, "none");
  const usable = (id: string | null | undefined) => id === null || k.courses.some((c) => c.id === id);
  if (k.learned.has(key) && usable(k.learned.get(key))) return out(k.learned.get(key)!, "known");
  if (SEAT.test(key)) return out(null, "seat_only");
  const t = k.titles.get(key); if (t && usable(t)) return out(t, "title");
  const hit = k.courses.filter((c) => nameKey(c.match_word) && key.includes(nameKey(c.match_word)));
  const longest = Math.max(0, ...hit.map((c) => nameKey(c.match_word).length)), best = hit.filter((c) => nameKey(c.match_word).length === longest);
  if (best.length && best.every((c) => dishKey(c) === dishKey(best[0]))) return out(best[0].id, "word");
  return out(null, best.length ? "ask" : "none");
}

async function book(sb: Sb, storeId: string, date: string): Promise<Book> {
  const [cs, ln, ac] = await Promise.all([
    sb.from("crs_courses").select("id,name,headline,brand_id,match_word,stay_minutes,sort_order,apply_from,apply_to,shukyaku_brands(name),crs_dishes(seq,name,note),crs_media_listings(media,media_course_id)").eq("store_id", storeId).eq("status", "active").order("sort_order"),
    sb.from("flr_course_names").select("name_key,course_id").eq("store_id", storeId),
    sb.from("crs_media_accounts").select("id,media,brand_id").eq("store_id", storeId).eq("is_active", true),
  ]);
  const courses = rows(cs).filter((c) => (!c.apply_from || c.apply_from <= date) && (!c.apply_to || c.apply_to >= date))
    .map((c) => ({ ...c, brand: c.shukyaku_brands?.name || "", dishes: (c.crs_dishes ?? []).sort((a: any, b: any) => a.seq - b.seq).map((d: any) => ({ seq: d.seq, name: d.name, note: d.note })) }));
  const acc = rows(ac), titles = new Map<string, string | null>();
  if (acc.length) {
    for (const m of rows(await sb.from("crs_media_current").select("account_id,media_course_id,t1:fields->>title,t2:fields->>COURSE_NAME,t3:fields->>courseName").in("account_id", acc.map((a) => a.id)))) {
      const a = acc.find((x) => x.id === m.account_id)!, key = nameKey(m.t1 || m.t2 || m.t3); if (!key) continue;
      const c = courses.find((x) => (x.brand_id ?? null) === (a.brand_id ?? null) && (x.crs_media_listings ?? []).some((l: any) => l.media === a.media && l.media_course_id === m.media_course_id)); if (!c) continue;
      titles.set(key, titles.has(key) && titles.get(key) !== c.id ? null : c.id); // 同じ題名が2つのコースにあるときは決めない
    }
  }
  return { courses, titles, learned: new Map(rows(ln).map((x) => [x.name_key, x.course_id])) };
}

const VISIT = "id,rsv_ref,table_no,party,label,course_id,course_name,stay_minutes,started_at,ended_at,flr_items(seq,name,note,served_at)";
const visitOut = (v: any) => ({ id: v.id, reservation_id: v.rsv_ref, table_no: v.table_no, party: v.party, label: v.label, course_id: v.course_id, course_name: v.course_name, stay_minutes: v.stay_minutes,
  status: v.ended_at ? "done" : "serving", started_at: v.started_at, ended_at: v.ended_at, items: (v.flr_items ?? []).sort((a: any, b: any) => a.seq - b.seq) });
async function oneVisit(sb: Sb, storeId: string, id: string) {
  const v = rows(await sb.from("flr_visits").select(VISIT).eq("id", id).eq("store_id", storeId))[0];
  return v ? visitOut(v) : bad("その席は見つかりません。画面を新しくします", "conflict", 409);
}
const RSV = "source,store_account,reservation_key,visit_time,stay_duration_min,party_size,child_count,status_normalized,table_no,course,menu,attribute,tag,memo,customer_name,imported_at";
const reservations = async (sb: Sb, storeId: string, date: string) => rows(await sb.from("rsv_reservations").select(RSV).eq("store_id", storeId).eq("visit_date", date).in("source", ["tabelog_note", "dinii"]).order("visit_time").limit(1000));

/* ---- だれが使っているか ---- */
type Actor = { kind: "device" | "user"; storeIds: string[]; user: string | null; device: string | null; manage: boolean; label?: string };
async function actorOf(sb: Sb, b: any, caller: () => Promise<Caller>, now: Date): Promise<Actor> {
  if (b.device !== undefined && b.device !== null) {
    const d = /^[0-9a-f]{64}$/.test(String(b.device)) ? rows(await sb.from("flr_devices").select("id,store_id,label,last_seen_at,stores(is_active)").eq("token_hash", await sha256Hex(String(b.device))).is("revoked_at", null))[0] : null;
    if (!d || d.stores?.is_active === false) return bad("この端末の登録が外れています。もう一度つないでください", "device_gone", 401);
    if (!d.last_seen_at || now.getTime() - Date.parse(d.last_seen_at) > 3e5) await sb.from("flr_devices").update({ last_seen_at: now.toISOString() }).eq("id", d.id);
    return { kind: "device", storeIds: [d.store_id], user: null, device: d.id, manage: false, label: d.label };
  }
  const c = await caller();
  return { kind: "user", storeIds: c.storeIds, user: c.id, device: null, manage: true };
}

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, "0")).join("");
const digits = () => { let s = ""; while (s.length < 8) { const x = crypto.getRandomValues(new Uint8Array(1))[0]; if (x < 250) s += x % 10; } return s; };

export async function handle(sb: Sb, b: any, caller: () => Promise<Caller>, now = new Date()): Promise<any> {
  if (b.action === "pair") {
    const code = String(b.code ?? "").normalize("NFKC").replace(/\D/g, "");
    if (code.length !== 8) bad("8けたの数字を入れてください", "bad_code");
    const token = hex(32);
    const id = rpc(await sb.rpc("flr_pair", { p_pair_hash: await sha256Hex("pair:" + code), p_token_hash: await sha256Hex(token) }));
    if (!id) bad("数字が違うか、10分を過ぎています。新しい数字を出してもらってください", "bad_code");
    const d = rows(await sb.from("flr_devices").select("label,stores(id,name)").eq("id", id))[0];
    return { token, store: d.stores, label: d.label };
  }
  const a = await actorOf(sb, b, caller, now);
  if (b.action === "me") {
    const st = a.storeIds.length ? rows(await sb.from("stores").select("id,name").in("id", a.storeIds).eq("is_active", true).order("sort_order")) : [];
    return { kind: a.kind, stores: st, can_manage: a.manage, ...(a.label ? { label: a.label } : {}) };
  }
  const store = uuid(b.store_id, "お店");
  if (!a.storeIds.includes(store)) bad("このお店は見られません", "forbidden", 403);
  const visit = () => uuid(b.visit_id, "席");
  const party = (v: any) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 500 ? n : bad("人数は 1〜500 で入れてください"); };
  const course = (v: any) => v ? uuid(v, "コース") : null;
  const date = businessDate(now);

  switch (b.action) {
    case "day": {
      const [rs, vs, k] = await Promise.all([
        reservations(sb, store, date),
        sb.from("flr_visits").select(VISIT).eq("store_id", store).or(`visit_date.eq.${date},ended_at.is.null`).gte("visit_date", new Date(Date.parse(date) - 2 * 864e5).toISOString().slice(0, 10)).order("started_at").then(rows),
        book(sb, store, date),
      ]);
      const byRef = new Map(vs.map((v) => [v.rsv_ref, v.id]));
      const list = await Promise.all(rs.map(async (r) => {
        const id = await refOf(r), m = matchCourse(r.course, k);
        return { id, time: String(r.visit_time ?? "").slice(0, 5), stay_min: r.stay_duration_min, table_no: r.table_no ?? "", party: r.party_size, child: r.child_count, name: surname(r.customer_name), course_text: r.course ?? "", ...m,
          flags: flagsOf(r.memo, r.attribute, r.tag, r.menu), has_memo: !!String(r.memo ?? "").trim(),
          status: /^cancelled/.test(r.status_normalized ?? "") ? "cancelled" : r.status_normalized === "visited" ? "visited" : "upcoming", visit_id: byRef.get(id) ?? null };
      }));
      return { date, now: now.toISOString(), imported_at: rs.map((r) => r.imported_at).sort().pop() ?? null, reservations: list, visits: vs.map(visitOut),
        courses: k.courses.map((c) => ({ id: c.id, name: c.name, headline: c.headline, brand: c.brand, dishes: c.dishes, stay_minutes: c.stay_minutes })) };
    }
    case "start": {
      const at = pressedAt(b.at, now), ref = b.reservation_id ? String(b.reservation_id) : null, table = text(b.table_no, 60), cid = course(b.course_id), day = businessDate(new Date(at));
      let r: any = null;
      if (ref) {
        if (!/^[0-9a-f]{64}$/.test(ref)) bad("予約が正しくありません");
        for (const x of await reservations(sb, store, day)) if (await refOf(x) === ref) r = x; // 取り込み直しで消えた予約でも、席は始められる（台帳に残す）
      } else if (!table) bad("卓番を入れてください");
      const id = rpc(await sb.rpc("flr_start", { p_id: uuid(b.id, "席"), p_store: store, p_date: day, p_ref: ref, p_table: table, p_party: party(b.party), p_label: text(b.label, 60), p_course: cid, p_at: at, p_user: a.user, p_device: a.device }));
      if (b.learn === true && r && nameKey(r.course) && !SEAT.test(nameKey(r.course))) rows(await sb.from("flr_course_names").upsert({ store_id: store, name_key: nameKey(r.course), course_id: cid, updated_at: now.toISOString() }));
      return { visit: await oneVisit(sb, store, id) };
    }
    case "serve": {
      const id = visit(), seq = Number(b.seq), on = b.on === true;
      if (!Number.isInteger(seq)) bad("料理が正しくありません");
      await oneVisit(sb, store, id);
      let q = sb.from("flr_items").update(on ? { served_at: pressedAt(b.at, now), served_by_user: a.user, served_by_device: a.device } : { served_at: null, served_by_user: null, served_by_device: null }).eq("visit_id", id).eq("seq", seq);
      if (on) q = q.is("served_at", null); // 2回押されても、最初の時刻を残す
      rows(await q.select("seq"));
      return { ok: true };
    }
    case "finish": {
      const id = visit(), on = b.on === true;
      await oneVisit(sb, store, id);
      let q = sb.from("flr_visits").update({ ended_at: on ? pressedAt(b.at, now) : null, updated_at: now.toISOString() }).eq("id", id).eq("store_id", store);
      if (on) q = q.is("ended_at", null);
      rows(await q.select("id"));
      return { ok: true };
    }
    case "edit": {
      const id = visit(), set: any = { updated_at: now.toISOString() };
      await oneVisit(sb, store, id);
      if ("table_no" in b) set.table_no = text(b.table_no, 60) || bad("卓番を入れてください");
      if ("party" in b) set.party = party(b.party);
      if ("label" in b) set.label = text(b.label, 60);
      if ("course_id" in b && !rpc(await sb.rpc("flr_set_course", { p_visit: id, p_store: store, p_course: course(b.course_id) }))) bad("料理を出したあとは、コースを変えられません。出した印を戻してから変えてください", "conflict", 409);
      rows(await sb.from("flr_visits").update(set).eq("id", id).eq("store_id", store).select("id"));
      return { visit: await oneVisit(sb, store, id) };
    }
    case "remove":
      if (!rpc(await sb.rpc("flr_remove", { p_visit: visit(), p_store: store }))) bad("料理を出したあとは、取り消せません", "conflict", 409);
      return { ok: true };
  }
  if (!a.manage) bad("端末の登録は、社長・本部・店長だけができます", "forbidden", 403);
  switch (b.action) {
    case "device_list": {
      const xs = rows(await sb.from("flr_devices").select("id,label,paired_at,last_seen_at,pair_expires_at").eq("store_id", store).is("revoked_at", null).order("created_at"));
      return { devices: xs.filter((d) => d.paired_at || Date.parse(d.pair_expires_at) > now.getTime()).map((d) => ({ id: d.id, label: d.label, paired: !!d.paired_at, last_seen_at: d.last_seen_at, expires_at: d.pair_expires_at })) };
    }
    case "device_new": {
      const label = text(b.label, 40) || bad("iPad の名前を入れてください"), code = digits(), exp = new Date(now.getTime() + 6e5).toISOString();
      rows(await sb.from("flr_devices").insert({ store_id: store, label, pair_hash: await sha256Hex("pair:" + code), pair_expires_at: exp, created_by: a.user }).select("id"));
      return { code, expires_at: exp };
    }
    case "device_revoke":
      rows(await sb.from("flr_devices").update({ revoked_at: now.toISOString(), token_hash: null, pair_hash: null }).eq("id", uuid(b.id, "端末")).eq("store_id", store).select("id"));
      return { ok: true };
  }
  return bad("不正な操作です");
}
