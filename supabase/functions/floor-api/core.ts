// 現場の画面の中身。決まり: 予約の元の行は書き換えない／お客様の名前は名字だけ・電話番号やメモの本文は返さない／店の外は見せない
// deno-lint-ignore-file no-explicit-any
import { type Caller, callerOf, GbpError, type Sb, sha256Hex } from "../_shared/gbp.ts";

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
// 画面に出す席: 今の営業日の分。朝5時をまたいで続いている席だけは、始めてから6時間まで残す（「終わりにする」の押し忘れを、次の日に出さない）
export const onBoard = (v: { visit_date: string; started_at: string | null }, date: string, now: Date): boolean => v.visit_date === date || (!!v.started_at && now.getTime() - Date.parse(v.started_at) < 6 * 36e5);
export const businessDate = (now: Date): string => new Date(now.getTime() + 4 * 36e5).toISOString().slice(0, 10); // 日本時間の朝5時で切り替わる
// 端末が押した時刻。電波が切れて後から届く分を考え、2日前まで・今より先は今にする
export function pressedAt(v: any, now: Date): string {
  const t = Date.parse(String(v ?? ""));
  if (!Number.isFinite(t) || t > now.getTime()) return now.toISOString();
  return t < now.getTime() - 2 * 864e5 ? bad("古すぎる記録なので、保存できませんでした") : new Date(t).toISOString();
}

// 手で足す「これから」の時刻。今日の営業日の中だけ
export function plannedAt(v: any, now: Date): string {
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) && businessDate(new Date(t)) === businessDate(now) ? new Date(t).toISOString() : bad("来店の時刻は、今日の営業時間の中で入れてください");
}

/* ---- 予約 ---- */
export const surname = (v: any): string | null => { const p = String(v ?? "").trim().split(/[\s　]+/).filter(Boolean); return p.length >= 2 ? p[0].slice(0, 12) : null; };
export const nameKey = (v: any): string => String(v ?? "").normalize("NFKC").replace(/\s+/g, "").slice(0, 200);
const SEAT = /席のみ/;
// 予約に書かれたコース。食べログのネット予約は「コース」欄、ホットペッパー・ぐるなび・電話などは「メニュー」欄に短い書き方で入る（例: 【日和3h/4980/8品】×1）
export const courseText = (r: any): string => (String(r.course ?? "").trim() || String(r.menu ?? "").trim()).replace(/\s*[×x]\s*\d+\s*(?=$|[,、\n])/g, "").trim();
// 1つの店に看板が2つあるときの手がかり（予約属性。例: HP匠味・TL匠味・LP鶏・うお：食べログ）
export const brandHint = (attr: any, courses: any[]): string | null => {
  const a = String(attr ?? "").normalize("NFKC"), k = ["匠味", "鶏", "うお", "黒"].find((w) => a.includes(w));
  return (k && courses.find((c) => String(c.brand ?? "").includes(k))?.brand_id) || null;
};
const reEsc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// match_word（例: 日和コース）がそのまま入っているか、短い書き方（<竹>・【日和3h】）で入っているか
const hasWord = (key: string, word: string) => {
  const w = nameKey(word); if (!w) return false;
  if (key.includes(w)) return true;
  const b = w.replace(/コース$/, ""); if (!b || b === w) return false;
  return new RegExp(`[<【(「\\[]${reEsc(b)}(?=[>】)」\\]]|\\d)|${reEsc(b)}\\d{1,2}[hHH]`).test(key);
};
const FLAGS: [string, RegExp][] = [["アレルギー", /アレルギ|ｱﾚﾙｷﾞ|allerg/i], ["食べられない物", /苦手|食べられ|食べれな|NG|抜き|不可/i], ["記念日", /誕生|記念|お祝い|バースデ|birthday/i], ["お子様", /子供|子ども|お子|ベビー|幼児/], ["車いす", /車椅子|車いす/]];
export const flagsOf = (...xs: any[]): string[] => { const s = xs.map((x) => String(x ?? "")).join("\n").normalize("NFKC"); return FLAGS.filter(([, re]) => re.test(s)).map(([n]) => n); };
export const refOf = (r: any): Promise<string> => sha256Hex(`${r.source}|${r.store_account}|${r.reservation_key}`);

export type Book = { courses: any[]; titles: Map<string, string | null>; learned: Map<string, string | null> };
const dishKey = (c: any) => JSON.stringify(c.dishes.map((d: any) => nameKey(d.name)));
// 予約に書かれたコース名 → 台帳のコース。1つに決まらなければ現場で選ぶ（ask）
export function matchCourse(raw: any, k: Book, brand: string | null = null): { course_id: string | null; match: string; count_differs: boolean } {
  const key = nameKey(raw), out = (id: string | null, match: string) => {
    const c = id && k.courses.find((x) => x.id === id), n = /全?(\d{1,2})品/.exec(key)?.[1];
    return { course_id: c ? id : null, match, count_differs: !!(c && n && c.dishes.length && Number(n) !== c.dishes.length) };
  };
  if (!key) return out(null, "none");
  const usable = (id: string | null | undefined) => id === null || k.courses.some((c) => c.id === id);
  if (k.learned.has(key) && usable(k.learned.get(key))) return out(k.learned.get(key)!, "known");
  if (SEAT.test(key)) return out(null, "seat_only");
  const t = k.titles.get(key); if (t && usable(t)) return out(t, "title");
  const every = k.courses.filter((c) => hasWord(key, c.match_word)), own = brand ? every.filter((c) => c.brand_id === brand) : [];
  const hit = own.length ? own : every;
  const longest = Math.max(0, ...hit.map((c) => nameKey(c.match_word).length)), best = hit.filter((c) => nameKey(c.match_word).length === longest);
  if (best.length && best.every((c) => dishKey(c) === dishKey(best[0]))) return out(best[0].id, "word");
  return out(null, best.length ? "ask" : "none");
}

// コース＝料理が出るもの（2026-12-25 社長）。飲み放題だけ・席のみは対象外。料理の欄に注意書きだけが入っているプランも料理に数えない
export const isDish = (name: any): boolean => { const n = nameKey(name); return !!n && !/^※|お通し代|オーダー制|飲み放題$/.test(n); };
export const isCourse = (c: any): boolean => !!c && c.dishes.some((d: any) => isDish(d.name));
const FOOD = /\d{1,2}品|食べ|\d{4}食|料理|鍋|焼|刺|しゃぶ|揚げ|盛/;
const DRINK = /飲み放題|飲放題|ドリンク|二次会/;
// 画面に並べるのはコースだけ。コースらしい言葉があるのに決められない予約（unknown）と、何も書かれていない予約（blank）は、見落とさないように分けて返す
export function kindOf(tx: string, channel: any, m: { course_id: string | null; match: string }, courses: any[]): "course" | "unknown" | "blank" | "other" {
  if (m.course_id) return isCourse(courses.find((c) => c.id === m.course_id)) ? "course" : "other";
  if (m.match === "known" || m.match === "seat_only") return "other";
  if (!tx) return /ウォークイン|フリー/.test(String(channel ?? "")) ? "other" : "blank";
  if (DRINK.test(nameKey(tx)) && !FOOD.test(nameKey(tx))) return "other"; // 飲み物だけ
  return m.match === "ask" || /コース|\d品|食べ飲み|食べ放題|\d{4}食|\dh\d{4}/i.test(nameKey(tx)) ? "unknown" : "other";
}

// 時期で内容が替わったコース（1月からの内容など）は、行が別になる。前に覚えた答えは、その日に使う行に読み替える
export function sameCourse(id: string | null, all: any[], today: any[]): string | null {
  if (!id || today.some((c) => c.id === id)) return id;
  const family = all.find((c) => c.id === id)?.family_id;
  return (family && today.find((c) => c.family_id === family)?.id) || id;
}
async function book(sb: Sb, storeId: string, date: string): Promise<Book> {
  const [cs, ln, ac] = await Promise.all([
    sb.from("crs_courses").select("id,family_id,name,headline,brand_id,match_word,stay_minutes,sort_order,apply_from,apply_to,shukyaku_brands(name),crs_dishes(seq,name,note),crs_media_listings(media,media_course_id)").eq("store_id", storeId).eq("status", "active").order("sort_order"),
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
  return { courses, titles, learned: new Map(rows(ln).map((x) => [x.name_key, sameCourse(x.course_id, rows(cs), courses)])) };
}

const VISIT = "id,rsv_ref,table_no,party,label,course_id,course_name,stay_minutes,planned_at,started_at,ended_at,flr_items(seq,name,note,qty,memo,served_at)";
const visitOut = (v: any) => ({ id: v.id, reservation_id: v.rsv_ref, table_no: v.table_no, party: v.party, label: v.label, course_id: v.course_id, course_name: v.course_name, stay_minutes: v.stay_minutes,
  status: v.ended_at ? "done" : v.started_at ? "serving" : "planned", planned_at: v.planned_at, started_at: v.started_at, ended_at: v.ended_at, items: (v.flr_items ?? []).sort((a: any, b: any) => a.seq - b.seq) });
async function oneVisit(sb: Sb, storeId: string, id: string) {
  const v = rows(await sb.from("flr_visits").select(VISIT).eq("id", id).eq("store_id", storeId))[0];
  return v ? visitOut(v) : bad("その席は見つかりません。画面を新しくします", "conflict", 409);
}
const RSV = "source,store_account,reservation_key,visit_time,stay_duration_min,party_size,child_count,status_normalized,table_no,course,menu,attribute,tag,memo,customer_name,imported_at,channel_normalized";
const reservations = async (sb: Sb, storeId: string, date: string) => rows(await sb.from("rsv_reservations").select(RSV).eq("store_id", storeId).eq("visit_date", date).in("source", ["tabelog_note", "dinii"]).order("visit_time").limit(1000));

// お店の席。席だけの台帳は無いので、予約帳の卓番（新しい方から1000件・90日以内）に出てくる席を集める。つなげた席「T1, T2」は1席ずつに分ける
const seatOrder = new Intl.Collator("ja", { numeric: true });
export const seatsOf = (xs: any[]): string[] => [...new Set(xs.flatMap((x) => String(x ?? "").normalize("NFKC").split(/[,、]/)).map((x) => x.trim()).filter((x) => x && x.length <= 12 && !/未/.test(x)))].sort(seatOrder.compare);
const seatMemo = new Map<string, { at: number; list: string[] }>(); // 画面は何度も読みに来るので、1時間は覚えておく
async function seats(sb: Sb, storeId: string, date: string, now: Date): Promise<string[]> {
  const m = seatMemo.get(storeId); if (m && now.getTime() - m.at < 36e5) return m.list;
  const q = await sb.from("rsv_reservations").select("table_no").eq("store_id", storeId).in("source", ["tabelog_note", "dinii"]).gte("visit_date", new Date(Date.parse(date) - 90 * 864e5).toISOString().slice(0, 10)).neq("table_no", "").order("visit_date", { ascending: false }).limit(1000);
  if (q.error) { console.error("floor seats", q.error.code); return m?.list ?? []; } // 席の一覧が出せなくても、画面は止めない（手で書ける）
  const list = seatsOf((q.data ?? []).map((x: any) => x.table_no));
  seatMemo.set(storeId, { at: now.getTime(), list });
  return list;
}

/* ---- 商品マニュアル（レシピ） ----
   中身は日報アプリの「マニュアル」で作る（manual_items・category=商品マニュアル）。この店の分と店舗共通だけ。下書き・停止・本部専用は出さない。 */
export const RECIPE = "商品マニュアル";
const link = (v: any): string | null => { const u = String(v ?? "").trim(); return /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null; };
const line = (v: any, max: number): string => String(v ?? "").trim().slice(0, max);
// 画面に渡す形にそろえる。盛り付け写真＝最初の「写真」。知らない部品は捨てる
export function recipeOut(m: any) {
  const blocks = (Array.isArray(m.content) ? m.content : []).flatMap((b: any): any[] => {
    if (b?.type === "photo") { const urls = (b.urls ?? []).map(link).filter(Boolean); return urls.length ? [{ type: "photo", urls }] : []; }
    if (b?.type === "ingredients") { const items = (b.items ?? []).map((x: any) => ({ name: line(x?.name, 80), qty: line(x?.qty, 40) })).filter((x: any) => x.name); return items.length ? [{ type: "ingredients", yield: line(b.yield, 40), items }] : []; }
    if (b?.type === "steps") { const items = (b.items ?? []).map((x: any) => ({ text: line(x?.text, 1000), photo: link(x?.photo_url), ...(x?.prep === true ? { prep: true } : {}) })).filter((x: any) => x.text || x.photo); return items.length ? [{ type: "steps", items }] : []; }
    if (b?.type === "video") { const url = link(b.url); return url ? [{ type: "video", url }] : []; }
    if (b?.type === "text" || b?.type === "heading") { const t = line(b.text, 3000); return t ? [{ type: b.type, text: t, ...(b.role === "point" ? { role: "point" } : {}) }] : []; }
    return [];
  });
  return { id: m.id, label: m.label, common: !m.store_id, photo: blocks.find((b: any) => b.type === "photo")?.urls[0] ?? null, url: link(m.url), blocks };
}
const recipes = async (sb: Sb, storeId: string) => rows(await sb.from("manual_items").select("id,store_id,label,url,content").eq("category", RECIPE).eq("is_active", true).eq("is_draft", false).eq("hq_only", false).or(`store_id.is.null,store_id.eq.${storeId}`).order("sort_order").order("label").limit(1000));
const recipeLinks = async (sb: Sb, storeId: string) => rows(await sb.from("flr_dish_manuals").select("name_key,manual_id").eq("store_id", storeId));
// 料理の名前 → マニュアル。同じ名前なら自動（お店の分が店舗共通より先）。手で結んだ分がいちばん強い
export function dishManuals(ms: any[], links: any[]): Record<string, { id: string; photo: string | null }> {
  const out = new Map<string, any>(), put = (k: string, m: any) => { if (k) out.set(k, { id: m.id, photo: recipeOut(m).photo }); };
  for (const m of ms.filter((m) => !m.store_id)) put(nameKey(m.label), m);
  for (const m of ms.filter((m) => m.store_id)) put(nameKey(m.label), m);
  for (const l of links) { const m = ms.find((x) => x.id === l.manual_id); if (m) put(l.name_key, m); }
  return Object.fromEntries(out);
}

/* ---- 予約帳を取り込んでいるお店 ----
   予約帳が無いお店を選んでも何も出ないので、お店の一覧から外す。60日より前で取り込みが止まった店も外れる。 */
const bookMemo = new Map<string, { at: number; has: boolean }>(); // 1時間は覚えておく
async function withBook(sb: Sb, ids: string[], now: Date): Promise<string[]> {
  const from = new Date(now.getTime() - 60 * 864e5).toISOString().slice(0, 10);
  const has = await Promise.all(ids.map(async (id) => {
    const m = bookMemo.get(id); if (m && now.getTime() - m.at < 36e5) return m.has;
    const q = await sb.from("rsv_reservations").select("id").eq("store_id", id).in("source", ["tabelog_note", "dinii"]).gte("visit_date", from).limit(1);
    if (q.error) { console.error("floor book", q.error.code); return m?.has ?? true; } // 確かめられないときは消さない（営業中の画面を止めない）
    const v = (q.data ?? []).length > 0; bookMemo.set(id, { at: now.getTime(), has: v });
    return v;
  }));
  return ids.filter((_, i) => has[i]);
}

/* ---- だれが使っているか ---- */
export type Actor = { kind: "device" | "user"; storeIds: string[]; user: string | null; device: string | null; manage: boolean; lead: boolean; label?: string };
export async function actorOf(sb: Sb, b: any, caller: () => Promise<Caller>, now: Date): Promise<Actor> {
  if (b.device !== undefined && b.device !== null) {
    const d = /^[0-9a-f]{64}$/.test(String(b.device)) ? rows(await sb.from("flr_devices").select("id,store_id,label,last_seen_at,all_stores,created_by,stores(is_active)").eq("token_hash", await sha256Hex(String(b.device))).is("revoked_at", null))[0] : null;
    if (!d || d.stores?.is_active === false) return bad("この端末の登録が外れています。もう一度つないでください", "device_gone", 401);
    if (!d.last_seen_at || now.getTime() - Date.parse(d.last_seen_at) > 3e5) await sb.from("flr_devices").update({ last_seen_at: now.toISOString() }).eq("id", d.id);
    // 登録した人の「今」の担当で決める。その人が辞めた・店長以下になったら、つないだ1店だけに戻る
    let more: string[] = [];
    if (d.all_stores && d.created_by) {
      const c = await callerOf(sb, d.created_by, true).catch((e) => { if (e instanceof GbpError && e.status === 403) return null; throw e; });
      if (c?.lead) more = c.storeIds;
    }
    return { kind: "device", storeIds: [...new Set([d.store_id, ...more])], user: null, device: d.id, manage: false, lead: false, label: d.label };
  }
  const c = await caller();
  return { kind: "user", storeIds: c.storeIds, user: c.id, device: null, manage: true, lead: !!c.lead };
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
    const ids = await withBook(sb, a.storeIds, now);
    const st = ids.length ? rows(await sb.from("stores").select("id,name").in("id", ids).eq("is_active", true).order("sort_order")) : [];
    return { kind: a.kind, stores: st, can_manage: a.manage, can_all: a.lead, ...(a.label ? { label: a.label } : {}) };
  }
  const store = uuid(b.store_id, "お店");
  if (!a.storeIds.includes(store)) bad("このお店は見られません", "forbidden", 403);
  const visit = () => uuid(b.visit_id, "席");
  const party = (v: any) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 500 ? n : bad("人数は 1〜500 で入れてください"); };
  const course = (v: any) => v ? uuid(v, "コース") : null;
  const date = businessDate(now);
  // 予約に書かれたコース名の答えを覚える（取り込み直しで予約が消えていたら、何もしない）
  const learn = async (ref: string, day: string, cid: string | null) => {
    for (const x of await reservations(sb, store, day)) {
      const key = nameKey(courseText(x)); if (await refOf(x) !== ref) continue;
      if (key && !SEAT.test(key)) rows(await sb.from("flr_course_names").upsert({ store_id: store, name_key: key, course_id: cid, updated_at: now.toISOString() }));
      return;
    }
  };

  switch (b.action) {
    case "day": {
      const [rs, vs, k, st, dm] = await Promise.all([
        reservations(sb, store, date),
        sb.from("flr_visits").select(VISIT + ",visit_date").eq("store_id", store).or(`visit_date.eq.${date},ended_at.is.null`).gte("visit_date", new Date(Date.parse(date) - 2 * 864e5).toISOString().slice(0, 10)).order("started_at").then(rows),
        book(sb, store, date),
        seats(sb, store, date, now),
        Promise.all([recipes(sb, store), recipeLinks(sb, store)]).then(([m, l]) => dishManuals(m, l)).catch(() => ({})), // 写真が出せなくても、提供の画面は止めない
      ]);
      const live = vs.filter((v) => onBoard(v, date, now));
      const byRef = new Map(live.map((v) => [v.rsv_ref, v.id]));
      const list = await Promise.all(rs.map(async (r) => {
        const id = await refOf(r), tx = courseText(r), m = matchCourse(tx, k, brandHint(r.attribute, k.courses));
        return { id, time: String(r.visit_time ?? "").slice(0, 5), stay_min: r.stay_duration_min, table_no: r.table_no ?? "", party: r.party_size, child: r.child_count, name: surname(r.customer_name), course_text: tx, ...m, kind: kindOf(tx, r.channel_normalized, m, k.courses), channel: r.channel_normalized ?? "",
          flags: flagsOf(r.memo, r.tag), has_memo: !!String(r.memo ?? "").trim(),
          status: /^cancelled/.test(r.status_normalized ?? "") ? "cancelled" : r.status_normalized === "visited" ? "visited" : "upcoming", visit_id: byRef.get(id) ?? null };
      }));
      return { date, now: now.toISOString(), imported_at: rs.map((r) => r.imported_at).sort().pop() ?? null, reservations: list, visits: live.map(visitOut), seats: st, dish_manuals: dm,
        courses: k.courses.filter(isCourse).map((c) => ({ id: c.id, name: c.name, headline: c.headline, brand: c.brand, dishes: c.dishes, stay_minutes: c.stay_minutes })) };
    }
    case "start": {
      const at = b.at ? pressedAt(b.at, now) : null, ref = b.reservation_id ? String(b.reservation_id) : null, table = text(b.table_no, 60), cid = course(b.course_id) ?? bad("コースを選んでください");
      const planned = at || ref ? null : plannedAt(b.planned_at, now), day = at ? businessDate(new Date(at)) : date;
      if (ref) { if (!/^[0-9a-f]{64}$/.test(ref)) bad("予約が正しくありません"); } else if (!table) bad("卓番を入れてください");
      const id = rpc(await sb.rpc("flr_put", { p_id: uuid(b.id, "席"), p_store: store, p_date: day, p_ref: ref, p_table: table, p_party: party(b.party), p_label: text(b.label, 60), p_course: cid, p_at: at, p_planned: planned, p_user: a.user, p_device: a.device }));
      if (b.learn === true && ref) await learn(ref, day, cid);
      return { visit: await oneVisit(sb, store, id) };
    }
    case "not_course":
      await learn(String(b.reservation_id ?? ""), date, null);
      return { ok: true };
    case "serve": {
      const id = visit(), seq = Number(b.seq), on = b.on === true;
      if (!Number.isInteger(seq)) bad("料理が正しくありません");
      if ((await oneVisit(sb, store, id)).status === "planned") bad("先に「始める」を押してください", "conflict", 409);
      let q = sb.from("flr_items").update(on ? { served_at: pressedAt(b.at, now), served_by_user: a.user, served_by_device: a.device } : { served_at: null, served_by_user: null, served_by_device: null }).eq("visit_id", id).eq("seq", seq);
      if (on) q = q.is("served_at", null); // 2回押されても、最初の時刻を残す
      rows(await q.select("seq"));
      return { ok: true };
    }
    case "item": { // 台数とメモ。all はその席の料理を全部同じ台数に
      const id = visit(), seq = Number(b.seq), all = b.all === true, set: any = {};
      if (!all && !Number.isInteger(seq)) bad("料理が正しくありません");
      if ("qty" in b) { const n = b.qty === null || b.qty === "" ? null : Number(b.qty); set.qty = n === null || (Number.isInteger(n) && n >= 1 && n <= 99) ? n : bad("台数は 1〜99 で入れてください"); }
      if ("memo" in b && !all) set.memo = text(b.memo, 100);
      await oneVisit(sb, store, id);
      if (Object.keys(set).length) { const q = sb.from("flr_items").update(set).eq("visit_id", id); rows(await (all ? q : q.eq("seq", seq)).select("seq")); }
      return { ok: true };
    }
    case "manuals": {
      const [ms, ls] = await Promise.all([recipes(sb, store), a.manage ? recipeLinks(sb, store) : []]);
      return { manuals: ms.map(recipeOut), ...(a.manage ? { links: Object.fromEntries(ls.map((l: any) => [l.name_key, l.manual_id])) } : {}) };
    }
    case "finish": {
      const id = visit(), on = b.on === true;
      if ((await oneVisit(sb, store, id)).status === "planned") bad("先に「始める」を押してください", "conflict", 409);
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
      if ("planned_at" in b) set.planned_at = plannedAt(b.planned_at, now);
      if ("course_id" in b && !rpc(await sb.rpc("flr_set_course", { p_visit: id, p_store: store, p_course: course(b.course_id) ?? bad("コースを選んでください") }))) bad("料理を出したあとは、コースを変えられません。出した印を戻してから変えてください", "conflict", 409);
      rows(await sb.from("flr_visits").update(set).eq("id", id).eq("store_id", store).select("id"));
      return { visit: await oneVisit(sb, store, id) };
    }
    case "remove":
      if (!rpc(await sb.rpc("flr_remove", { p_visit: visit(), p_store: store }))) bad("料理を出したあとは、取り消せません", "conflict", 409);
      return { ok: true };
  }
  if (!a.manage) bad("この操作は、社長・本部・チーム長・店長だけができます", "forbidden", 403);
  switch (b.action) {
    case "dish_link": { // 料理とマニュアルを手で結ぶ。空なら自動に戻す
      const key = nameKey(b.name) || bad("料理が正しくありません");
      if (!b.manual_id) { rows(await sb.from("flr_dish_manuals").delete().eq("store_id", store).eq("name_key", key).select("name_key")); return { ok: true }; }
      const mid = uuid(b.manual_id, "マニュアル");
      if (!(await recipes(sb, store)).some((m) => m.id === mid)) bad("そのマニュアルは、このお店では使えません");
      rows(await sb.from("flr_dish_manuals").upsert({ store_id: store, name_key: key, manual_id: mid, updated_by: a.user, updated_at: now.toISOString() }).select("name_key"));
      return { ok: true };
    }
    case "device_list": {
      const xs = rows(await sb.from("flr_devices").select("id,label,paired_at,last_seen_at,pair_expires_at,all_stores").eq("store_id", store).is("revoked_at", null).order("created_at"));
      return { devices: xs.filter((d) => d.paired_at || Date.parse(d.pair_expires_at) > now.getTime()).map((d) => ({ id: d.id, label: d.label, paired: !!d.paired_at, last_seen_at: d.last_seen_at, expires_at: d.pair_expires_at, all: !!d.all_stores })) };
    }
    case "device_new": {
      const label = text(b.label, 40) || bad("iPad の名前を入れてください"), code = digits(), exp = new Date(now.getTime() + 6e5).toISOString();
      if (b.all === true && !a.lead) bad("お店を切り替えられる iPad は、チーム長・本部・社長だけが登録できます", "forbidden", 403);
      rows(await sb.from("flr_devices").insert({ store_id: store, label, pair_hash: await sha256Hex("pair:" + code), pair_expires_at: exp, created_by: a.user, all_stores: b.all === true }).select("id"));
      return { code, expires_at: exp };
    }
    case "device_revoke":
      rows(await sb.from("flr_devices").update({ revoked_at: now.toISOString(), token_hash: null, pair_hash: null }).eq("id", uuid(b.id, "端末")).eq("store_id", store).select("id"));
      return { ok: true };
  }
  return bad("不正な操作です");
}
