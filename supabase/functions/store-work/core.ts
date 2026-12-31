// 店の iPad の仕事の中身。決まり: 記録は消さない（直すときは undone_at）／だれがやったかは必ず本人の番号かログインで決める／体調はだれかを残さない／お店の外は見せない
// deno-lint-ignore-file no-explicit-any
import { callerOf, GbpError, type Sb } from "../_shared/gbp.ts";
import { actorOf, businessDate } from "../floor-api/core.ts";
import type { Ev } from "./slack.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, BUCKET = "store-work";
const bad = (m: string, code = "input", status = 400): never => { throw new GbpError(status, m, code); };
const uuid = (v: any, what: string): string => UUID.test(String(v ?? "")) ? String(v).toLowerCase() : bad(`${what}が正しくありません`);
const text = (v: any, max: number): string => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
function rows(r: { data: any; error: any }): any[] { if (r.error) { if (r.error.code === "23505") bad("ほかの人が先に入れました。画面を新しくします", "conflict", 409); console.error("stw", r.error.code); throw new Error("db"); } return r.data ?? []; }

// 営業日の 0:00 からの分（朝5時で切り替わるので 300〜1739）
export const minuteOf = (now: Date): number => { const m = Math.floor((now.getTime() + 9 * 36e5) / 6e4) % 1440; return m < 300 ? m + 1440 : m; };
export const dayOf = (date: string): number => new Date(date + "T00:00:00Z").getUTCDay();
const isDate = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;

/* ---- だれが（4けたの番号 → 20分だけの印） ---- */
let keyP: Promise<CryptoKey> | null = null;
const hmac = async (s: string): Promise<string> => {
  keyP ??= crypto.subtle.importKey("raw", new TextEncoder().encode("stw:" + (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || bad("設定が終わっていません", "not_ready", 500))), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", await keyP, new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
};
export const pinHash = (uid: string, pin: string) => hmac(`pin|${uid}|${pin}`);
export const pinOf = (v: any): string => { const p = String(v ?? "").normalize("NFKC"); return /^\d{4}$/.test(p) ? p : bad("4けたの数字を入れてください"); };
export const weakPin = (p: string): boolean => /^(\d)\1{3}$/.test(p) || "01234567890".includes(p) || "09876543210".includes(p);
export async function makeWho(uid: string, device: string, now: Date): Promise<string> { const e = now.getTime() + 12e5; return `${uid}.${e}.${await hmac(`who|${uid}|${device}|${e}`)}`; }
export async function readWho(v: any, device: string, now: Date): Promise<string> {
  const [uid, e, sig] = String(v ?? "").split(".");
  if (!UUID.test(uid ?? "") || !(Number(e) > now.getTime()) || sig !== await hmac(`who|${uid}|${device}|${e}`)) return bad("担当の人を選び直してください", "who", 401);
  return uid;
}

// 終わっていない仕事（Slack の知らせ用）。お休みの日は空
export async function openLists(sb: Sb, store: string, date: string): Promise<{ id: string; name: string; due: number | null; left: string[] }[]> {
  const [of, ls, du, it, rc, cl] = await Promise.all([
    sb.from("stw_off").select("off_on").eq("store_id", store).eq("off_on", date).then(rows), sb.from("stw_lists").select("id,name").eq("is_active", true).order("sort").then(rows), sb.from("stw_due").select("list_id,due_min,due_min_we").eq("store_id", store).then(rows),
    sb.from("stw_items").select("id,list_id,store_id,label,days,sort").eq("is_active", true).or(`store_id.is.null,store_id.eq.${store}`).then(rows),
    sb.from("stw_records").select("item_id").eq("store_id", store).eq("work_date", date).is("undone_at", null).then(rows), sb.from("stw_closes").select("list_id").eq("store_id", store).eq("work_date", date).is("undone_at", null).then(rows)]);
  if (of.length) return [];
  const we = [0, 6].includes(dayOf(date)), done = new Set(rc.map((x) => x.item_id));
  return ls.filter((l) => !cl.some((x) => x.list_id === l.id)).map((l) => { const mine = todays(it.filter((i) => i.list_id === l.id), store, date), d = du.find((x) => x.list_id === l.id); return { id: l.id, name: l.name, n: mine.length, due: d ? (we && d.due_min_we) || d.due_min : null, left: mine.filter((i) => !done.has(i.id)).map((i) => i.label) }; }).filter((l) => l.n);
}

type Who = { stores: string[]; admin: boolean; manage: boolean; uid: string | null; device: string | null };
async function whoIs(sb: Sb, b: any, uidOf: () => Promise<string | null>, now: Date): Promise<Who> {
  if (b.device !== undefined && b.device !== null) {
    const a = await actorOf(sb, b, () => bad("ログインが必要です", "login", 401), now);
    return { stores: a.storeIds, admin: false, manage: false, uid: null, device: a.device };
  }
  const uid = await uidOf(); if (!uid) return bad("ログインが必要です", "login", 401);
  const c = await callerOf(sb, uid, true).catch((e) => { if (e instanceof GbpError && e.status === 403) return null; throw e; });
  if (c) return { stores: c.storeIds, admin: c.admin, manage: true, uid, device: null };
  const u = rows(await sb.from("users").select("id").eq("id", uid).eq("is_active", true))[0]; if (!u) return bad("この機能は使えません", "forbidden", 403);
  return { stores: rows(await sb.from("user_stores").select("store_id").eq("user_id", uid)).map((x) => x.store_id), admin: false, manage: false, uid, device: null };
}

/* ---- 写真 ---- */
const PATH = /^[0-9a-f-]{36}\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.jpg$/;
async function photoOf(sb: Sb, v: any, store: string, date: string): Promise<string> {
  const p = String(v ?? "");
  if (!PATH.test(p) || !p.startsWith(`${store}/${date}/`)) return bad("写真を撮ってください");
  const q = await sb.storage.from(BUCKET).list(p.slice(0, p.lastIndexOf("/")), { search: p.slice(p.lastIndexOf("/") + 1), limit: 1 });
  if (q.error) throw new Error("storage");
  return q.data?.length ? p : bad("写真が届いていません。もう一度撮ってください");
}
async function signed(sb: Sb, paths: (string | null | undefined)[]): Promise<(p: any) => string | null> {
  const xs = [...new Set(paths.filter(Boolean))] as string[]; if (!xs.length) return () => null;
  const q = await sb.storage.from(BUCKET).createSignedUrls(xs, 7200), m = new Map((q.data ?? []).map((x: any) => [x.path, x.signedUrl]));
  return (p) => (p && m.get(p)) || null;
}

/* ---- 1日分 ---- */
const REQ = "id,send_id,store_id,title,need_photo,urgent,due_on,photo,status,reply_photo,reply_note,done_by,done_at,again_note,created_by,created_at";
export const todays = (items: any[], store: string, date: string): any[] => items.filter((i) => (!i.store_id || i.store_id === store) && (!i.days || i.days.includes(dayOf(date)))).sort((a, b) => a.sort - b.sort);
async function dayData(sb: Sb, store: string, date: string, now: Date): Promise<any> {
  const today = businessDate(now), we = [0, 6].includes(dayOf(date));
  const [ls, du, it, rc, cl, fa, rq, of] = await Promise.all([
    sb.from("stw_lists").select("id,key,name,note,sort").eq("is_active", true).order("sort").then(rows), sb.from("stw_due").select("list_id,due_min,due_min_we").eq("store_id", store).then(rows),
    sb.from("stw_items").select("id,list_id,store_id,label,kind,note,max_temp,days,sort").eq("is_active", true).or(`store_id.is.null,store_id.eq.${store}`).then(rows),
    sb.from("stw_records").select("id,item_id,label,result,temp,fix,photo,late,by_user,at,stw_items(list_id,kind)").eq("store_id", store).eq("work_date", date).is("undone_at", null).order("at").then(rows),
    sb.from("stw_closes").select("list_id,late,by_user,at").eq("store_id", store).eq("work_date", date).is("undone_at", null).then(rows),
    sb.from("stw_faults").select("id,place,memo,stops,photo,status,by_user,at").eq("store_id", store).or(`status.neq.fixed,updated_at.gte.${new Date(now.getTime() - 7 * 864e5).toISOString()}`).order("at", { ascending: false }).limit(50).then(rows),
    sb.from("stw_requests").select(REQ).eq("store_id", store).in("status", ["open", "again", "done"]).order("urgent", { ascending: false }).order("created_at").limit(50).then(rows),
    sb.from("stw_off").select("off_on").eq("store_id", store).eq("off_on", date).then(rows),
  ]);
  const ids = [...new Set([...rc, ...cl, ...fa].map((x) => x.by_user).concat(rq.map((x) => x.done_by)).filter(Boolean))];
  const nm = new Map((ids.length ? rows(await sb.from("users").select("id,name").in("id", ids)) : []).map((u) => [u.id, u.name]));
  const url = await signed(sb, [...rc, ...fa, ...rq].flatMap((x) => [x.photo, x.reply_photo])), min = date === today ? minuteOf(now) : date < today ? 1740 : 0;
  const recOut = (r: any) => ({ id: r.id, result: r.result, temp: r.temp, fix: r.fix, photo: url(r.photo), late: r.late, by: nm.get(r.by_user) ?? "", at: r.at });
  return {
    date, today: date === today, off: of.length > 0, now: now.toISOString(),
    lists: ls.map((l) => {
      const d = du.find((x) => x.list_id === l.id), due = d ? (we && d.due_min_we) || d.due_min : null, mine = todays(it.filter((i) => i.list_id === l.id), store, date), c = cl.find((x) => x.list_id === l.id);
      const items = mine.map((i) => { const r = rc.find((x) => x.item_id === i.id); return { id: i.id, label: r?.label ?? i.label, kind: i.kind, note: i.note, max: i.max_temp, rec: r ? recOut(r) : null }; });
      for (const r of rc) if (r.stw_items?.list_id === l.id && !mine.some((i) => i.id === r.item_id)) items.push({ id: r.item_id, label: r.label, kind: r.stw_items.kind, note: "", max: null, rec: recOut(r) }); // 後で無くした項目も、記録は見せる
      return { id: l.id, key: l.key, name: l.name, note: l.note, due, late: due !== null && !c && !of.length && min > due, soon: due !== null && !c && min <= due && due - min <= 30, items, close: c ? { by: nm.get(c.by_user) ?? "", at: c.at, late: c.late } : null };
    }),
    faults: fa.map((f) => ({ id: f.id, place: f.place, memo: f.memo, stops: f.stops, photo: url(f.photo), status: f.status, by: nm.get(f.by_user) ?? "", at: f.at })),
    requests: rq.map((r) => ({ id: r.id, title: r.title, need_photo: r.need_photo, urgent: r.urgent, due_on: r.due_on, photo: url(r.photo), status: r.status, reply_photo: url(r.reply_photo), reply_note: r.reply_note, by: nm.get(r.done_by) ?? "", done_at: r.done_at, again_note: r.again_note, created_at: r.created_at })),
  };
}

export async function handle(sb: Sb, b: any, uidOf: () => Promise<string | null>, now = new Date(), emit: (e: Ev) => void = () => {}): Promise<any> {
  const a = await whoIs(sb, b, uidOf, now), date = businessDate(now);
  const live = rows(await sb.from("stw_stores").select("store_id,stores(id,name,sort_order,is_active)")).filter((x) => x.stores?.is_active && a.stores.includes(x.store_id)).map((x) => x.stores).sort((x, y) => (x.sort_order ?? 0) - (y.sort_order ?? 0));
  if (b.action === "me") {
    const u = a.uid ? rows(await sb.from("users").select("name").eq("id", a.uid))[0] : null;
    return { kind: a.device ? "device" : "user", admin: a.admin, manage: a.manage, name: u?.name ?? null, stores: live.map((s) => ({ id: s.id, name: s.name })) };
  }
  const inScope = (v: any): string => { const s = uuid(v, "お店"); return live.some((x) => x.id === s) ? s : bad("このお店は見られません", "forbidden", 403); };
  const upload = async (store: string) => { const p = `${store}/${date}/${crypto.randomUUID()}.jpg`, q = await sb.storage.from(BUCKET).createSignedUploadUrl(p); if (q.error || !q.data) throw new Error("storage"); return { path: p, url: q.data.signedUrl }; };

  /* ---- 本部だけ ---- */
  if (/^hq_/.test(String(b.action))) {
    if (!a.admin || !a.uid) bad("この操作は、社長と本部だけができます", "forbidden", 403);
    const mine = live.map((s) => s.id), log = async (id: string, action: string, note = "", photo: string | null = null) => { rows(await sb.from("stw_request_log").insert({ request_id: id, action, note, photo, by_user: a.uid }).select("id")); };
    const req = async () => rows(await sb.from("stw_requests").select("id,status").eq("id", uuid(b.id, "お願い")).in("store_id", mine))[0] ?? bad("そのお願いは見つかりません", "conflict", 409);
    const move = async (from: string[], set: any, action: string, note = "") => {
      const r = await req(), q = rows(await sb.from("stw_requests").update({ ...set, updated_at: now.toISOString() }).eq("id", r.id).in("status", from).select("id"));
      if (!q.length) bad("ほかの人が先に変えました。画面を新しくします", "conflict", 409);
      await log(r.id, action, note); emit({ t: "decided", id: r.id }); return { ok: true };
    };
    switch (b.action) {
      case "hq_upload": return await upload(inScope(b.store_id));
      case "hq_send": {
        const stores: string[] = [...new Set((Array.isArray(b.store_ids) ? b.store_ids : []).map(inScope))] as string[]; if (!stores.length) bad("お店を選んでください");
        const title = text(b.title, 120) || bad("お願いする内容を書いてください"); if (typeof b.need_photo !== "boolean") bad("写真がいるかを選んでください");
        const due = b.due_on ? (isDate(b.due_on) && b.due_on >= date ? b.due_on : bad("期限は、今日からあとの日にしてください")) : null;
        const src = String(b.photo ?? "").split("/")[0], photo = b.photo ? await photoOf(sb, b.photo, inScope(src), date) : null, send = uuid(b.send_id, "送信");
        const had = rows(await sb.from("stw_requests").select("id").eq("send_id", send)); if (had.length) return { sent: had.length }; // 2回押されても1回だけ
        const xs = rows(await sb.from("stw_requests").insert(stores.map((s) => ({ send_id: send, store_id: s, title, need_photo: b.need_photo, urgent: b.urgent === true, due_on: due, photo, source: b.source === "slack" ? "slack" : "portal", created_by: a.uid }))).select("id"));
        rows(await sb.from("stw_request_log").insert(xs.map((x) => ({ request_id: x.id, action: "sent", note: title, photo, by_user: a.uid }))).select("id"));
        xs.forEach((x) => emit({ t: "sent", id: x.id })); return { sent: xs.length };
      }
      case "hq_list": {
        const from = new Date(now.getTime() - 30 * 864e5).toISOString();
        const [rq, fa] = await Promise.all([
          sb.from("stw_requests").select(REQ).in("store_id", mine).or(`status.in.(open,again,done),updated_at.gte.${from}`).order("created_at", { ascending: false }).limit(300).then(rows),
          sb.from("stw_faults").select("id,store_id,place,memo,stops,photo,status,by_user,at").in("store_id", mine).or(`status.neq.fixed,updated_at.gte.${from}`).order("at", { ascending: false }).limit(200).then(rows)]);
        const ids = [...new Set([...rq.flatMap((r) => [r.done_by, r.created_by]), ...fa.map((f) => f.by_user)].filter(Boolean))], nm = new Map((ids.length ? rows(await sb.from("users").select("id,name").in("id", ids)) : []).map((u) => [u.id, u.name])), sn = new Map(live.map((s) => [s.id, s.name]));
        const url = await signed(sb, [...rq, ...fa].flatMap((x) => [x.photo, x.reply_photo]));
        return { date, requests: rq.map((r) => ({ ...r, store: sn.get(r.store_id), photo: url(r.photo), reply_photo: url(r.reply_photo), by: nm.get(r.done_by) ?? "", from: nm.get(r.created_by) ?? "" })), faults: fa.map((f) => ({ ...f, store: sn.get(f.store_id), photo: url(f.photo), by: nm.get(f.by_user) ?? "" })) };
      }
      case "hq_ok": return await move(["done"], { status: "ok" }, "ok");
      case "hq_again": { const n = text(b.note, 200) || bad("どこを直してほしいかを書いてください"); return await move(["done"], { status: "again", again_note: n, reply_photo: null, reply_note: "", done_by: null, done_at: null }, "again", n); } // 前の写真とやった人は log に残る
      case "hq_cancel": return await move(["open", "again"], { status: "cancelled" }, "cancelled");
      case "hq_fault": {
        const st = ["new", "arranging", "fixed"].includes(b.status) ? b.status : bad("状態が正しくありません"), id = uuid(b.id, "故障");
        if (!rows(await sb.from("stw_faults").update({ status: st, updated_at: now.toISOString() }).eq("id", id).in("store_id", mine).neq("status", st).select("id")).length) bad("ほかの人が先に変えました。画面を新しくします", "conflict", 409);
        rows(await sb.from("stw_fault_log").insert({ fault_id: id, status: st, by_user: a.uid }).select("id")); emit({ t: "fault_status", id }); return { ok: true };
      }
      case "hq_off": {
        const s = inScope(b.store_id), d = isDate(b.date) && b.date >= date ? b.date : bad("お休みにできるのは、今日からあとの日です");
        rows(b.on === true ? await sb.from("stw_off").upsert({ store_id: s, off_on: d, by_user: a.uid }).select("off_on") : await sb.from("stw_off").delete().eq("store_id", s).eq("off_on", d).select("off_on")); return { ok: true };
      }
    }
    bad("不正な操作です");
  }

  const store = inScope(b.store_id);
  const people = async () => { // その店の人。iPad で名前を選ぶときと、番号を確かめるときの両方で同じ範囲
    const ids = rows(await sb.from("user_stores").select("user_id").eq("store_id", store)).map((x) => x.user_id);
    return ids.length ? rows(await sb.from("users").select("id,name").in("id", ids).eq("is_active", true).order("name")) : [];
  };
  switch (b.action) {
    case "day": {
      const d = b.date === undefined ? date : isDate(b.date) && (b.date <= date || (a.manage && Date.parse(b.date) - Date.parse(date) <= 90 * 864e5)) ? b.date : bad("日付が正しくありません");
      if (d !== date && !a.manage) bad("前の日の記録は、店長以上だけが見られます", "forbidden", 403);
      return { day: await dayData(sb, store, d, now) };
    }
    case "staff": {
      const ps = await people(), ids = ps.map((p) => p.id), from = new Date(now.getTime() - 14 * 864e5).toISOString().slice(0, 10);
      const [pn, rc] = await Promise.all([ids.length ? sb.from("stw_pins").select("user_id").in("user_id", ids).then(rows) : [], sb.from("stw_records").select("by_user").eq("store_id", store).gte("work_date", from).order("at", { ascending: false }).limit(1000).then(rows)]);
      const has = new Set(pn.map((x: any) => x.user_id)), cnt = new Map<string, number>(); rc.forEach((r: any) => cnt.set(r.by_user, (cnt.get(r.by_user) ?? 0) + 1));
      return { staff: ps.map((p) => ({ id: p.id, name: p.name, pin: has.has(p.id), used: cnt.get(p.id) ?? 0 })) };
    }
    case "pin": {
      if (!a.device) bad("番号は、お店の iPad で使います");
      const uid = uuid(b.user_id, "名前"), pin = pinOf(b.pin); if (!(await people()).some((p) => p.id === uid)) bad("このお店の人ではありません", "forbidden", 403);
      if (b.make === true && weakPin(pin)) bad("1234 や 0000 のような、当てやすい番号は使えません", "weak");
      const q = await sb.rpc("stw_pin", { p_user: uid, p_hash: await pinHash(uid, pin), p_new: b.make === true, p_device: a.device }); if (q.error) throw new Error("db");
      if (q.data === "ok" || q.data === "made") return { who: await makeWho(uid, a.device!, now) };
      return bad(({ none: "まだ番号がありません。はじめに決めてください", has: "もう番号が決まっています", locked: "間違いが続いたので、10分ほど待ってください" } as any)[q.data] ?? "番号が違います", q.data, q.data === "locked" ? 429 : 400);
    }
    case "pin_reset": {
      if (!a.manage) bad("この操作は、店長以上だけができます", "forbidden", 403);
      const uid = uuid(b.user_id, "名前"); if (!(await people()).some((p) => p.id === uid)) bad("このお店の人ではありません", "forbidden", 403);
      rows(await sb.from("stw_pins").delete().eq("user_id", uid).select("user_id")); return { ok: true };
    }
  }
  /* ---- ここから先は、だれがやったかが要る ---- */
  const by = a.uid ?? await readWho(b.who, a.device!, now), stamp = { by_user: by, device_id: a.device, at: now.toISOString() };
  if (!a.uid && !(await people()).some((p) => p.id === by)) bad("担当の人を選び直してください", "who", 401); // 20分の間に外れた人
  const min = minuteOf(now), out = async () => ({ day: await dayData(sb, store, date, now) });
  const lateFor = async (list: string) => { const d = rows(await sb.from("stw_due").select("due_min,due_min_we").eq("list_id", list).eq("store_id", store))[0]; return !!d && min > (([0, 6].includes(dayOf(date)) && d.due_min_we) || d.due_min); };
  const active = async (f: (q: any) => any) => todays(rows(await f(sb.from("stw_items").select("id,list_id,store_id,label,kind,max_temp,days,sort").eq("is_active", true).or(`store_id.is.null,store_id.eq.${store}`))), store, date);
  switch (b.action) {
    case "upload": return await upload(store);
    case "rec": {
      const i = (await active((q) => q.eq("id", uuid(b.item_id, "項目"))))[0] ?? bad("その項目は、今日の仕事にありません。画面を新しくします", "conflict", 409), id = uuid(b.id, "記録"), r: any = { result: "ok", temp: null, fix: "", photo: null };
      if (b.skip !== undefined) { r.result = "skip"; r.fix = text(b.skip, 60) || bad("できない理由を選んでください"); }
      else if (i.kind === "photo") r.photo = await photoOf(sb, b.photo, store, date);
      else if (i.kind === "temp") {
        const t = typeof b.temp === "number" && Math.abs(b.temp) <= 60 ? Math.round(b.temp * 10) / 10 : bad("温度を数字で入れてください"); r.temp = t;
        if (t > Number(i.max_temp)) { r.result = "ng"; r.fix = text(b.fix, 60) || bad("どうしたかを選んでください"); }
      } else if (i.kind !== "check" && b.ng === true) { r.result = "ng"; r.fix = text(b.fix, 60) || bad("どうしたかを選んでください"); }
      if (rows(await sb.from("stw_records").select("id").eq("id", id)).length) return await out(); // 同じ送信が2回届いた
      rows(await sb.from("stw_records").insert({ id, item_id: i.id, store_id: store, work_date: date, label: i.label, late: await lateFor(i.list_id), ...r, ...stamp }).select("id"));
      if (i.kind === "temp" && r.result === "ng") emit({ t: "temp", id });
      return await out();
    }
    case "undo": {
      const r = rows(await sb.from("stw_records").update({ undone_at: now.toISOString(), undone_by: by }).eq("id", uuid(b.id, "記録")).eq("store_id", store).eq("work_date", date).is("undone_at", null).select("item_id,stw_items(list_id)"))[0];
      if (r) rows(await sb.from("stw_closes").update({ undone_at: now.toISOString() }).eq("store_id", store).eq("work_date", date).eq("list_id", r.stw_items.list_id).is("undone_at", null).select("id"));
      return await out();
    }
    case "finish": {
      const list = uuid(b.list_id, "仕事"), xs = await active((q) => q.eq("list_id", list)), done = new Set(rows(await sb.from("stw_records").select("item_id").eq("store_id", store).eq("work_date", date).is("undone_at", null)).map((r) => r.item_id));
      if (!xs.length || xs.some((i) => !done.has(i.id))) bad("まだ終わっていない所があります", "conflict", 409);
      rows(await sb.from("stw_closes").insert({ list_id: list, store_id: store, work_date: date, late: await lateFor(list), ...stamp }).select("id"));
      emit({ t: "finish", id: date, list, store });
      return await out();
    }
    case "fault": {
      const id = uuid(b.id, "故障"), place = text(b.place, 40) || bad("何がこわれたかを選んでください"); if (typeof b.stops !== "boolean") bad("営業できるかを選んでください");
      const photo = await photoOf(sb, b.photo, store, date);
      if (!rows(await sb.from("stw_faults").select("id").eq("id", id)).length) {
        rows(await sb.from("stw_faults").insert({ id, store_id: store, place, memo: text(b.memo, 200), stops: b.stops, photo, ...stamp }).select("id"));
        rows(await sb.from("stw_fault_log").insert({ fault_id: id, status: "new", by_user: by }).select("id"));
        emit({ t: "fault", id });
      }
      return await out();
    }
    case "reply": {
      const r = rows(await sb.from("stw_requests").select("id,need_photo").eq("id", uuid(b.id, "お願い")).eq("store_id", store).in("status", ["open", "again"]))[0]; if (!r) bad("このお願いは、もう終わっています。画面を新しくします", "conflict", 409);
      const photo = r.need_photo || b.photo ? await photoOf(sb, b.photo, store, date) : null, note = text(b.note, 200);
      if (!rows(await sb.from("stw_requests").update({ status: "done", reply_photo: photo, reply_note: note, done_by: by, done_at: now.toISOString(), updated_at: now.toISOString() }).eq("id", r.id).in("status", ["open", "again"]).select("id")).length) bad("ほかの人が先に入れました。画面を新しくします", "conflict", 409);
      rows(await sb.from("stw_request_log").insert({ request_id: r.id, action: "done", note, photo, by_user: by, device_id: a.device }).select("id"));
      emit({ t: "reply", id: r.id });
      return await out();
    }
  }
  return bad("不正な操作です");
}
