// Googleカレンダー連携: 予定・共有・接続状態の操作（担当F・2026-12-14）
// POST { action, ... }。操作できるカレンダーは「本人のメイン(primary)」と「本人の専用N-Styleシフト(shift)」だけ。
// 呼んだ人の確認・ロール判定・共有先の判定は、すべてこのEF内（サーバー側）で行う。トークンは戻り値・ログに出さない。
// action=cleanup は service_role 専用（無効化・退職・対象ロールから外れた人の接続をGoogle側で失効→削除。毎時のcronから）。
// デプロイ: supabase functions deploy google-calendar-api --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc
import { slackPost } from "../_shared/slack.ts";
import {
  COLOR_IDS, currentKeyVersion, PEER_SCOPE, corsHeaders, decryptToken, domainOf, emailAllowed, encryptToken, gcal, jsonRes, refreshAccessToken,
  requireCaller, revokeToken, SHIFT_CALENDAR_NAME, svc, userStillAllowed,
} from "../_shared/google-calendar.ts";

type Sb = ReturnType<typeof svc>;
const audit = (sb: Sb, user_id: string | null, action: string, detail: Record<string, unknown> = {}) =>
  sb.from("google_calendar_audit").insert({ user_id, action, detail });

// 接続の取得とアクセストークンの用意（無効になっていたら接続を片付けて「つなぎ直し」を返す）
async function prepare(sb: Sb, userId: string): Promise<{ link?: any; token?: string; err?: { status: number; msg: string } }> {
  const { data: link } = await sb.from("google_calendar_links").select("*").eq("user_id", userId).maybeSingle();
  if (!link) return { err: { status: 409, msg: "Googleカレンダーと未接続です" } };
  let refresh: string;
  try { refresh = await decryptToken(link.token_cipher, link.key_version); }
  catch (_) { return { err: { status: 500, msg: "接続情報を読めませんでした。接続し直してください" } }; }
  // 古い鍵で保存されていたら、現行の鍵で保存し直す（鍵の入れ替え）
  if (link.key_version !== currentKeyVersion()) {
    const e = await encryptToken(refresh);
    await sb.from("google_calendar_links").update({ token_cipher: e.cipher, key_version: e.version, updated_at: new Date().toISOString() }).eq("user_id", userId);
  }
  const r = await refreshAccessToken(refresh);
  if (!r.ok) {
    if (r.invalid) { await sb.from("google_calendar_links").delete().eq("user_id", userId); await audit(sb, userId, "link_invalid"); return { err: { status: 409, msg: "Googleとの接続が切れています。もう一度つないでください" } }; }
    return { err: { status: 502, msg: "Googleに接続できませんでした。少し待ってやり直してください" } };
  }
  return { link, token: r.token };
}
function calId(link: any, which: string): string | null {
  if (which === "primary") return "primary";
  if (which === "shift") return link.shift_calendar_id ?? null;
  return null; // 任意のカレンダーIDは受け付けない
}
const gErr = (r: { status: number; body: any }) => {
  const er = r.body?.error, e0 = er?.errors?.[0];
  const hint = e0 ? `（原因の記号: ${String(e0.reason ?? "").slice(0, 40)}${e0.location ? " / " + String(e0.location).slice(0, 40) : ""}）` : "";   // 画面に出して原因を調べやすくする（鍵や個人情報は含まない）
  return { status: r.status === 404 ? 404 : r.status >= 500 ? 502 : 400, msg: (String(er?.message ?? "Googleがエラーを返しました").slice(0, 160) + hint).slice(0, 240) };
};
// 更新で「消す」(null) を送るのは、その項目が今の予定にあるときだけ（無いのにnullを送ると、Googleが400 Requiredを返す場合があるため）
function pruneNulls(body: any, cur: any) {
  if (body.colorId === null && !cur?.colorId) delete body.colorId;
  const pr = body.extendedProperties?.private;
  if (pr) for (const k of Object.keys(pr)) if (pr[k] === null && !cur?.extendedProperties?.private?.[k]) delete pr[k];
}

const s200 = (v: unknown, n: number) => String(v ?? "").slice(0, n);
function eventBody(b: any): { ok: true; v: any } | { ok: false; msg: string } {
  const summary = s200(b.summary, 200).trim();
  if (!summary) return { ok: false, msg: "タイトルを入れてください" };
  const v: any = { summary, description: s200(b.description, 4000), location: s200(b.location, 300) };
  const cid = String(b.colorId ?? "");
  if (cid && !COLOR_IDS.includes(cid)) return { ok: false, msg: "色が正しくありません" };
  v.colorId = cid || null;   // 空=予定表の既定色（nullで解除）
  // 対面/オンライン: オンラインの場合は会議のURLを「場所」に入れる（Googleカレンダー上でリンクとして開ける）。区別は非公開プロパティnsModeに記録
  const mode = String(b.mode ?? "inperson") === "online" ? "online" : "inperson";
  if (mode === "online") {
    const url = String(b.meetingUrl ?? "").trim();
    if (!/^https?:\/\/[^\s]{4,500}$/.test(url)) return { ok: false, msg: "オンライン会議のURL（https://…）を入れてください" };
    v.location = url;
  }
  // 公開範囲（予定ごと）: default=予定表の共有設定のとおり／public=見られる人に中身も／private=自分だけ（共有した人には「予定あり」としか見えない）
  const vis = String(b.visibility ?? "default");
  if (!["default", "public", "private"].includes(vis)) return { ok: false, msg: "公開範囲が正しくありません" };
  v.visibility = vis;
  const pid = String(b.placeId ?? "");
  if (pid && !/^[A-Za-z0-9_-]{10,300}$/.test(pid)) return { ok: false, msg: "場所の情報が正しくありません" };
  const ft = s200(b.fromText, 300).trim(), ht = s200(b.homeText, 300).trim();   // 予定ごとの出発地・帰宅地（この予定だけの設定。ほかの予定には影響しない）
  v.extendedProperties = { private: { nsMode: mode, nsPlaceId: mode === "inperson" && pid ? pid : null, nsFrom: mode === "inperson" && ft ? ft : null, nsHome: mode === "inperson" && ht ? ht : null } };   // 場所の候補から選んだときのGoogleのPlace ID（次の移動先の通知などで使う）
  const dt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
  const d = /^\d{4}-\d{2}-\d{2}$/;
  if (b.allDay) {
    if (!d.test(b.startDate ?? "") || !d.test(b.endDate ?? "")) return { ok: false, msg: "日付が正しくありません" };
    v.start = { date: b.startDate }; v.end = { date: b.endDate }; // endDateは終了日の翌日（Googleの仕様）
  } else {
    if (!dt.test(b.start ?? "") || !dt.test(b.end ?? "")) return { ok: false, msg: "日時が正しくありません" };
    if (b.end <= b.start) return { ok: false, msg: "終了は開始より後にしてください" };
    v.start = { dateTime: b.start + (b.start.length === 16 ? ":00" : ""), timeZone: "Asia/Tokyo" };
    v.end = { dateTime: b.end + (b.end.length === 16 ? ":00" : ""), timeZone: "Asia/Tokyo" };
  }
  return { ok: true, v };
}

// ---- 移動時間（前後）: 別の予定「🚗 移動」として入れ、本体の予定のIDを非公開プロパティに記録して連動させる ----
const TRAVEL_COLOR = "5"; // 黄色（バナナ）
const mins = (v: unknown) => { const n = Math.floor(Number(v ?? 0)); return Number.isFinite(n) && n > 0 && n <= 300 ? n : 0; };
function shiftLocal(t: string, m: number): string { // "YYYY-MM-DDTHH:MM(:SS)" を分だけずらす（日本時間の文字列のまま計算）
  const d = new Date(t.slice(0, 16) + ":00Z"); d.setUTCMinutes(d.getUTCMinutes() + m);
  return d.toISOString().slice(0, 16) + ":00";
}
// ---- 繰り返し（定期予定）----
// 画面からは、構造（頻度・間隔・曜日・終わり）だけを受け取り、サーバーでRRULEを組み立てる（任意の文字列は通さない）
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const pad2 = (n: number) => String(n).padStart(2, "0");
function untilStr(date: string, allDay: boolean): string { const d = date.replace(/-/g, ""); return allDay ? d : `${d}T145959Z`; }   // 日本時間のその日の終わり（=UTC 14:59:59）まで
function buildRrule(rep: any, startDate: string, allDay: boolean): { ok: true; rule: string } | { ok: false; msg: string } {
  const freq = String(rep?.freq ?? "");
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return { ok: false, msg: "繰り返しの種類が正しくありません" };
  const interval = Math.floor(Number(rep.interval ?? 1)); if (!(interval >= 1 && interval <= 99)) return { ok: false, msg: "繰り返しの間隔は1〜99にしてください" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return { ok: false, msg: "日付が正しくありません" };
  const sd = new Date(startDate + "T00:00:00Z");
  const parts = [`FREQ=${freq}`]; if (interval > 1) parts.push(`INTERVAL=${interval}`);
  if (freq === "WEEKLY") { const days = [...new Set((Array.isArray(rep.byDay) ? rep.byDay : []).map(String).filter((x: string) => WD.includes(x)))] as string[]; parts.push(`BYDAY=${(days.length ? days : [WD[sd.getUTCDay()]]).join(",")}`); }
  if (freq === "MONTHLY" && rep.monthMode === "nth") { const day = sd.getUTCDate(); parts.push(`BYDAY=${day > 28 ? -1 : Math.ceil(day / 7)}${WD[sd.getUTCDay()]}`); }   // 第◯◯曜日（29日以降は最終◯曜日）
  const en = rep.end ?? { type: "never" };
  if (en.type === "count") { const c = Math.floor(Number(en.count)); if (!(c >= 1 && c <= 999)) return { ok: false, msg: "回数は1〜999にしてください" }; parts.push(`COUNT=${c}`); }
  else if (en.type === "until") { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(en.until ?? "")) || String(en.until) < startDate) return { ok: false, msg: "繰り返しの終了日は、開始日以降にしてください" }; parts.push(`UNTIL=${untilStr(String(en.until), allDay)}`); }
  return { ok: true, rule: "RRULE:" + parts.join(";") };
}
function parseRrule(rules: any): any {   // 画面に戻す用。単純な形だけ構造にし、複雑なものは custom で返す
  const line = (Array.isArray(rules) ? rules : []).find((x: any) => String(x).startsWith("RRULE:"));
  if (!line || (rules as any[]).length > 1) return Array.isArray(rules) && rules.length ? { custom: true, text: String(rules[0]).slice(0, 100) } : null;
  const kv: Record<string, string> = {}; for (const p of String(line).slice(6).split(";")) { const [k, v] = p.split("="); kv[k] = v; }
  const known = ["FREQ", "INTERVAL", "BYDAY", "COUNT", "UNTIL"];
  if (Object.keys(kv).some((k) => !known.includes(k)) || !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(kv.FREQ)) return { custom: true, text: String(line).slice(0, 100) };
  const out: any = { freq: kv.FREQ, interval: Number(kv.INTERVAL ?? 1) || 1, end: { type: "never" } };
  if (kv.BYDAY) { if (kv.FREQ === "WEEKLY") out.byDay = kv.BYDAY.split(","); else if (kv.FREQ === "MONTHLY" && /^-?\d[A-Z]{2}$/.test(kv.BYDAY)) out.monthMode = "nth"; else return { custom: true, text: String(line).slice(0, 100) }; }
  if (kv.COUNT) out.end = { type: "count", count: Number(kv.COUNT) };
  else if (kv.UNTIL) { const u = kv.UNTIL; out.end = { type: "until", until: u.includes("T") ? new Date(Date.parse(`${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}T${u.slice(9, 11)}:${u.slice(11, 13)}:${u.slice(13, 15)}Z`) + 9 * 3600000).toISOString().slice(0, 10) : `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}` }; }
  return out;
}
// 「これ以降」用: 今の繰り返しを、指定の時刻の直前で終わらせる（回数指定・複雑な繰り返しは不可）
function endBefore(rules: any, instStart: string, allDay: boolean): { ok: true; rules: string[] } | { ok: false; msg: string } {
  const arr = Array.isArray(rules) ? rules.map(String) : [];
  if (arr.length !== 1 || !arr[0].startsWith("RRULE:")) return { ok: false, msg: "この繰り返しは複雑なため、「これ以降」は使えません。「この予定だけ」か「すべて」を選んでください" };
  const parts = arr[0].slice(6).split(";");
  if (parts.some((x) => x.startsWith("COUNT="))) return { ok: false, msg: "回数を決めた繰り返しは、「これ以降」は使えません。「この予定だけ」か「すべて」を選んでください" };
  const u = allDay ? new Date(Date.parse(instStart.slice(0, 10) + "T00:00:00Z") - 86400000).toISOString().slice(0, 10).replace(/-/g, "")
    : new Date(Date.parse(instStart.slice(0, 16) + ":00+09:00") - 1000).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  return { ok: true, rules: ["RRULE:" + [...parts.filter((x) => !x.startsWith("UNTIL=")), `UNTIL=${u}`].join(";")] };
}
function travelBody(kind: "before" | "after", mainId: string, title: string, start: string, end: string, m: number, visibility = "default", rec?: string[]) {
  const st = kind === "before" ? shiftLocal(start, -m) : end.slice(0, 16) + ":00";   // 前=開始のm分前から開始まで／後=終了からm分間
  const en = kind === "before" ? start.slice(0, 16) + ":00" : shiftLocal(end, m);
  return {
    summary: `🚗 移動（${title}${kind === "before" ? "へ" : "から"}）`, colorId: TRAVEL_COLOR, visibility,   // 移動の予定は、本体と同じ公開範囲（非公開の予定のタイトルが移動の予定から漏れないように）
    start: { dateTime: st, timeZone: "Asia/Tokyo" }, end: { dateTime: en, timeZone: "Asia/Tokyo" },
    extendedProperties: { private: { nsTravelFor: mainId, nsTravelKind: kind } },
    ...(rec && rec.length ? { recurrence: rec } : {}),   // 繰り返しの予定の移動も、同じ繰り返しにする
  };
}
async function travelEvents(token: string, base: string, mainId: string): Promise<any[]> {
  const q = new URLSearchParams({ privateExtendedProperty: `nsTravelFor=${mainId}`, maxResults: "10" });
  const r = await gcal(token, `${base}/events?${q}`);
  return r.ok ? (r.body.items ?? []) : [];
}
async function syncTravel(token: string, base: string, mainId: string, v: any, before: number, after: number, rec?: string[]): Promise<boolean> {
  let ok = true;
  const existing = await travelEvents(token, base, mainId);
  for (const kind of ["before", "after"] as const) {
    const m = kind === "before" ? before : after;
    const cur = existing.find((e: any) => e.extendedProperties?.private?.nsTravelKind === kind);
    if (m > 0 && v.start?.dateTime) {
      const body = travelBody(kind, mainId, v.summary, v.start.dateTime, v.end.dateTime, m, v.visibility ?? "default", rec);
      const r = cur ? await gcal(token, `${base}/events/${encodeURIComponent(cur.id)}`, { method: "PATCH", body: JSON.stringify(body) })
        : await gcal(token, `${base}/events`, { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) ok = false;
    } else if (cur) {
      await gcal(token, `${base}/events/${encodeURIComponent(cur.id)}`, { method: "DELETE" });
    }
  }
  return ok;
}

// ---- 経路の所要時間（Googleの経路検索 Routes API。鍵はサーバーだけが持つ。画面・戻り値・ログに出さない）----
// 共有の権限（Googleの共有ルールと同じ）: freeBusyReader=予定ありだけ（中身は見えない）／reader=予定の中身も見られる／writer=編集もできる。ownerは付けない
const SHARE_ROLES = ["freeBusyReader", "reader", "writer"];
const DETAIL_ROLES = ["reader", "writer"];   // 予定の中身が見える権限（移動前のSlack通知は、持ち主が相手を選んだ場合だけ送るので、権限は問わない）
const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;
function routePoint(x: any): any | null {
  const pid = String(x?.placeId ?? ""); if (pid && PLACE_ID_RE.test(pid)) return { placeId: pid };
  const t = String(x?.text ?? "").trim().slice(0, 300); return t ? { address: t } : null;
}
const jstMs = (t: string) => Date.parse(t.slice(0, 16) + ":00+09:00");
async function routeOnce(key: string, o: any, d: any, mode: string, whenIso: string, arrive: boolean, avoidHighways = false) {
  const body: any = { origin: o, destination: d, travelMode: mode === "drive" ? "DRIVE" : "TRANSIT", languageCode: "ja", regionCode: "JP", units: "METRIC" };
  if (mode === "drive") { body.routingPreference = "TRAFFIC_AWARE"; body.departureTime = whenIso; if (avoidHighways) body.routeModifiers = { avoidHighways: true }; }   // 高速を使わない=avoidHighways
  else if (arrive) body.arrivalTime = whenIso; else body.departureTime = whenIso;
  const r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.duration" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    // Googleの返答の「理由コード」だけを返す（例: SERVICE_DISABLED=APIが無効／API_KEY_SERVICE_BLOCKED=鍵の制限）。鍵・プロジェクト番号などは含めない
    const det = (j?.error?.details ?? []).find((x: any) => x?.reason)?.reason;
    const reason = String(det ?? j?.error?.status ?? r.status).replace(/[^A-Z0-9_]/gi, "").slice(0, 60);
    // Googleの説明文（切り分け用）。長い数字（プロジェクト番号など）・鍵らしい文字列は伏せて、200字まで
    const gmsg = String(j?.error?.message ?? "").replace(/AIza[0-9A-Za-z_-]{20,}/g, "…").replace(/\d{6,}/g, "…").slice(0, 200);
    return { ok: false as const, status: r.status, denied: r.status === 403 || j?.error?.status === "PERMISSION_DENIED", reason, gmsg };
  }
  const sec = parseInt(String(j.routes?.[0]?.duration ?? "").replace("s", ""), 10);
  return Number.isFinite(sec) ? { ok: true as const, sec } : { ok: false as const, status: 404, denied: false };
}
// 過去の日時は、同じ曜日・時刻の次の週に置き換えて「ふだんの混み具合」で予測する
function futureMs(ms: number): { ms: number; approx: boolean } {
  let t = ms, approx = false; const min = Date.now() + 120000;
  while (t < min) { t += 7 * 86400000; approx = true; }
  return { ms: t, approx };
}

// ---- 移動前のSlack通知（5分ごと）。移動の開始の30分前に、次の移動先を相手の個人DMへ送る ----
const esc2 = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const jp = (d: Date, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", ...o }).format(d);
const hmJp = (d: Date) => jp(d, { hour: "2-digit", minute: "2-digit", hour12: false });
// 出社中か（スマレジの打刻: 今日の出勤打刻があり退勤前／またはシフトの時間内）。打刻は1時間おきに取り込まれる
async function atWork(sb: Sb, userId: string, now = Date.now()): Promise<boolean> {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date(now));
  const { data } = await sb.from("attendance_records").select("clock_in,clock_out,shift_start,shift_end").eq("user_id", userId).eq("work_date", today);
  return (data ?? []).some((r: any) => (r.clock_in && (!r.clock_out || Date.parse(r.clock_out) > now)) || (r.shift_start && r.shift_end && Date.parse(r.shift_start) <= now && now <= Date.parse(r.shift_end)));
}
async function travelNotifyTick(sb: Sb) {
  const { data: rows } = await sb.from("google_calendar_travel_notify").select("owner_user_id,target_user_id,only_at_work");
  const byOwner = new Map<string, string[]>();
  const onlyWork = new Set<string>();
  for (const r of rows ?? []) { byOwner.set(r.owner_user_id, [...(byOwner.get(r.owner_user_id) ?? []), r.target_user_id]); if (r.only_at_work !== false) onlyWork.add(`${r.owner_user_id}:${r.target_user_id}`); }
  const workCache = new Map<string, boolean>();
  let sent = 0, checked = 0;
  for (const [owner, targets] of byOwner) {
    if (!(await userStillAllowed(sb, owner))) continue;
    const p = await prepare(sb, owner); if (p.err) continue;
    const token = p.token!;
    const now = Date.now();
    const q = new URLSearchParams({ timeMin: new Date(now).toISOString(), timeMax: new Date(now + 31 * 60000).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "20", privateExtendedProperty: "nsTravelKind=before" });
    const lr = await gcal(token, `/calendars/primary/events?${q}`);
    const travels = (lr.ok ? (lr.body.items ?? []) : []).filter((e: any) => e.status !== "cancelled" && e.start?.dateTime && Date.parse(e.start.dateTime) > now && Date.parse(e.start.dateTime) - now <= 30 * 60000);
    if (!travels.length) continue;
    // いま実際に共有している相手だけ（Google側で共有を外していたら送らない）
    const ar = await gcal(token, "/calendars/primary/acl");
    const shared = new Set<string>((ar.ok ? (ar.body.items ?? []) : []).filter((x: any) => x.scope?.type === "user" && SHARE_ROLES.includes(x.role)).map((x: any) => String(x.scope.value).toLowerCase()));   // 「予定ありだけ」の人には中身を送らない
    const { data: ow } = await sb.from("users").select("name").eq("id", owner).maybeSingle();
    for (const t of travels) {
      const mainId = t.extendedProperties?.private?.nsTravelFor; if (!mainId) continue;
      const mr = await gcal(token, `/calendars/primary/events/${encodeURIComponent(mainId)}`);
      if (!mr.ok) continue;
      const m = mr.body; checked++;
      const loc = String(m.location ?? "").trim();
      if (m.status === "cancelled" || m.visibility === "private" || m.visibility === "confidential" || !m.start?.dateTime || !loc) continue;   // 非公開・場所なしは送らない
      if (m.extendedProperties?.private?.nsMode === "online" || /^https?:\/\//.test(loc)) continue;   // オンラインは移動なし
      const tStart = new Date(t.start.dateTime), tEnd = new Date(t.end.dateTime), mStart = new Date(m.start.dateTime), mEnd = new Date(m.end.dateTime);
      const lead = Math.round((tEnd.getTime() - tStart.getTime()) / 60000);
      const pid = String(m.extendedProperties?.private?.nsPlaceId ?? "");
      const map = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(loc)}${pid && PLACE_ID_RE.test(pid) ? "&query_place_id=" + encodeURIComponent(pid) : ""}`;
      const text = [
        `🚗 *${esc2(ow?.name ?? "予定の持ち主")}さんの次の移動先*（移動の30分前のお知らせ）`,
        `• 予定: ${esc2(String(m.summary ?? "(予定あり)").slice(0, 100))}`,
        `• 日時: ${jp(mStart, { month: "numeric", day: "numeric", weekday: "short" })} ${hmJp(mStart)}〜${hmJp(mEnd)}`,
        `• 移動の開始: ${hmJp(tStart)}（約${lead}分）`,
        `• 場所: ${esc2(loc.slice(0, 200))}`,
        `• 地図: <${map}|Googleマップで開く>`,
      ].join("\n");
      for (const tu of targets) {
        const { data: tl } = await sb.from("google_calendar_links").select("google_email").eq("user_id", tu).maybeSingle();
        if (!tl || !shared.has(String(tl.google_email).toLowerCase())) continue;
        if (!(await userStillAllowed(sb, tu))) continue;
        if (onlyWork.has(`${owner}:${tu}`)) {   // 「出社中だけ」の相手は、出社していないときは送らない
          if (!workCache.has(tu)) workCache.set(tu, await atWork(sb, tu));
          if (!workCache.get(tu)) continue;
        }
        const ok = await slackPost(sb, `user:${tu}`, text, { event: "calendar_travel", source: "google-calendar-api", dedupe_key: `gcal-travel:${owner}:${tu}:${t.id}:${tStart.toISOString()}` });
        if (ok) { sent++; await audit(sb, owner, "travel_notify", { target_user: tu }); }
      }
    }
  }
  return { ok: true, owners: byOwner.size, checked, sent };
}

// ---- 共有された人による編集（代理編集）----
// 相手（予定の持ち主）が、予定表を自分に「編集もできる」で共有しているときだけ、持ち主の予定を編集できる。
// 共有の有無はGoogle側の共有設定が正本で、毎回サーバーが確認する。書き込みは持ち主の接続で行う（共有された人のトークンには新しい許可を足さない）。
// 編集できるのは「非公開でない」「移動の予定でない」予定だけ。持ち主へ、変更内容をSlackの個人DMで知らせる。
type PeerCtx = { ownerId: string; ownerName: string; token: string; base: string; grant: boolean } | { err: { status: number; msg: string } };
async function peerCtx(sb: Sb, callerId: string, callerLink: any, uid: string): Promise<PeerCtx> {
  if (!uid || uid === callerId) return { err: { status: 400, msg: "自分の予定は「自分のカレンダー」で編集できます" } };
  if (!(await userStillAllowed(sb, uid))) return { err: { status: 404, msg: "その人はカレンダーを使えません" } };
  const p = await prepare(sb, uid);
  if (p.err) return { err: { status: 409, msg: "その人のカレンダーとの接続が切れているため、編集できません" } };
  const { data: ow } = await sb.from("users").select("name").eq("id", uid).maybeSingle();
  const { data: gr } = await sb.from("google_calendar_add_grants").select("owner_user_id").eq("owner_user_id", uid).eq("target_user_id", callerId).maybeSingle();
  return { ownerId: uid, ownerName: ow?.name ?? "", token: p.token!, base: "/calendars/primary", grant: !!gr };
}
// 予定ごとの編集許可: 持ち主がその予定に「参加者」として追加し、参加者の編集を許可している予定だけ
const peerAllowed = (m: any, myEmail: string, mine = false) => mine || !!m.guestsCanModify && (m.attendees ?? []).some((x: any) => String(x.email ?? "").toLowerCase() === myEmail && x.responseStatus !== "declined");
const peerEditable = (m: any) => !(m.extendedProperties?.private?.nsTravelFor) && m.status !== "cancelled" && m.visibility !== "private" && m.visibility !== "confidential" && !!m.start;
const slackT = (t: string, n = 80) => esc2(String(t ?? "").replace(/\s+/g, " ").slice(0, n));
const tsOf = (x: any, local: boolean) => x?.dateTime ? Date.parse(local ? String(x.dateTime).slice(0, 16) + ":00+09:00" : x.dateTime) : null;
const whenJp = (st: any, en: any, local: boolean) => {
  if (st?.date) return `${st.date}（終日）`;
  const a = tsOf(st, local), e = tsOf(en, local); if (!a || !e) return "";
  return `${jp(new Date(a), { month: "numeric", day: "numeric" })} ${hmJp(new Date(a))}〜${hmJp(new Date(e))}`;
};
// 変更前（Googleの予定）と変更後（画面から来た値）の違いを、Slack用の行にする
function diffLines(cur: any, nv: any, curTv: { before: number; after: number }, newTv: { before: number; after: number }): string[] {
  const out: string[] = [];
  if ((cur.summary ?? "") !== (nv.summary ?? "")) out.push(`• タイトル: ${slackT(cur.summary)} → ${slackT(nv.summary)}`);
  const w0 = whenJp(cur.start, cur.end, false), w1 = whenJp(nv.start, nv.end, true);
  if (w0 !== w1) out.push(`• 日時: ${w0} → ${w1}`);
  const modeOf = (e: any) => e.extendedProperties?.private?.nsMode === "online" || (!e.extendedProperties?.private?.nsMode && /^https?:\/\//.test(e.location ?? "")) ? "online" : "inperson";
  const m0 = modeOf(cur), m1 = modeOf(nv);
  if (m0 !== m1) out.push(`• 開催方法: ${m0 === "online" ? "オンライン" : "対面"} → ${m1 === "online" ? "オンライン" : "対面"}`);
  if ((cur.location ?? "") !== (nv.location ?? "")) out.push(`• ${m1 === "online" ? "会議のURL" : "場所"}: ${slackT(cur.location || "(なし)", 120)} → ${slackT(nv.location || "(なし)", 120)}`);
  const pf0 = cur.extendedProperties?.private ?? {}, pf1 = nv.extendedProperties?.private ?? {};
  if ((pf0.nsFrom ?? "") !== (pf1.nsFrom ?? "")) out.push(`• 出発地: ${slackT(pf0.nsFrom || "(なし)", 100)} → ${slackT(pf1.nsFrom || "(なし)", 100)}`);
  if ((pf0.nsHome ?? "") !== (pf1.nsHome ?? "")) out.push(`• 帰宅地: ${slackT(pf0.nsHome || "(なし)", 100)} → ${slackT(pf1.nsHome || "(なし)", 100)}`);
  if ((cur.description ?? "") !== (nv.description ?? "")) out.push(`• メモ: ${slackT(cur.description || "(なし)", 60)} → ${slackT(nv.description || "(なし)", 60)}`);
  if ((cur.colorId ?? "") !== (nv.colorId ?? "")) out.push("• 色を変更");
  if (curTv.before !== newTv.before) out.push(`• 移動（前）: ${curTv.before ? curTv.before + "分" : "なし"} → ${newTv.before ? newTv.before + "分" : "なし"}`);
  if (curTv.after !== newTv.after) out.push(`• 移動（後）: ${curTv.after ? curTv.after + "分" : "なし"} → ${newTv.after ? newTv.after + "分" : "なし"}`);
  return out;
}
// 繰り返しの予定の「この予定だけ」: 同じ回の移動の予定（繰り返しの1回）だけを直す／消す
async function travelInstanceFor(token: string, base: string, tid: string, kind: "before" | "after", oldStart: string, oldEnd: string): Promise<any | null> {
  const t0 = Date.parse(oldStart.slice(0, 16) + ":00+09:00"), t1 = Date.parse(oldEnd.slice(0, 16) + ":00+09:00");
  const q = new URLSearchParams({ timeMin: new Date(t0 - 8 * 3600000).toISOString(), timeMax: new Date(t1 + 8 * 3600000).toISOString() });
  const r = await gcal(token, `${base}/events/${encodeURIComponent(tid)}/instances?${q}`);
  for (const i of r.ok ? (r.body.items ?? []) : []) {
    if (kind === "before" && Date.parse(i.end?.dateTime ?? "") === t0) return i;
    if (kind === "after" && Date.parse(i.start?.dateTime ?? "") === t1) return i;
  }
  return null;
}
async function syncTravelInstance(token: string, base: string, masterId: string, instId: string, v: any, before: number, after: number, oldStart: string, oldEnd: string): Promise<boolean> {
  let ok = true;
  const series = await travelEvents(token, base, masterId);
  for (const kind of ["before", "after"] as const) {
    const m = kind === "before" ? before : after;
    const ts = series.find((e: any) => e.extendedProperties?.private?.nsTravelKind === kind);
    const inst = ts ? await travelInstanceFor(token, base, ts.id, kind, oldStart, oldEnd) : null;
    if (m > 0 && v.start?.dateTime) {
      const body = travelBody(kind, instId, v.summary, v.start.dateTime, v.end.dateTime, m, v.visibility ?? "default");
      if (inst) { delete (body as any).extendedProperties; const r = await gcal(token, `${base}/events/${encodeURIComponent(inst.id)}`, { method: "PATCH", body: JSON.stringify(body) }); if (!r.ok) ok = false; }
      else { const r = await gcal(token, `${base}/events`, { method: "POST", body: JSON.stringify(body) }); if (!r.ok) ok = false; }   // その回に移動がまだ無ければ、その回だけの移動として作る
    } else if (inst) {
      await gcal(token, `${base}/events/${encodeURIComponent(inst.id)}`, { method: "DELETE" });
    }
  }
  return ok;
}
async function currentTravel(token: string, base: string, eid: string): Promise<{ before: number; after: number }> {
  const cur = { before: 0, after: 0 };
  for (const t of await travelEvents(token, base, eid)) { const k = t.extendedProperties?.private?.nsTravelKind; if ((k === "before" || k === "after") && t.start?.dateTime && t.end?.dateTime) cur[k as "before" | "after"] = Math.round((Date.parse(t.end.dateTime) - Date.parse(t.start.dateTime)) / 60000); }
  return cur;
}
async function notifyOwnerOfEdit(sb: Sb, ctx: { ownerId: string }, editorId: string, eid: string, title: string, lines: string[], kind = "edit"): Promise<boolean> {
  if (!lines.length) return false;
  const { data: ed } = await sb.from("users").select("name").eq("id", editorId).maybeSingle();
  const text = [kind === "create" ? `📝 *${esc2(ed?.name ?? "共有した人")}さんが、あなたのカレンダーに予定を追加しました*` : `✏️ *${esc2(ed?.name ?? "共有した人")}さんが、あなたの予定を変更しました*`, `• 予定: ${slackT(title, 100)}`, ...(kind === "create" ? [] : ["【変更点】"]), ...lines, `• ${kind === "create" ? "追加" : "変更"}した時刻: ${jp(new Date(), { month: "numeric", day: "numeric" })} ${hmJp(new Date())}`].join("\n");
  return await slackPost(sb, `user:${ctx.ownerId}`, text, { event: kind === "create" ? "calendar_peer_create" : "calendar_peer_edit", source: "google-calendar-api", dedupe_key: `gcal-peer-${kind}:${ctx.ownerId}:${eid}:${Date.now()}` });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです" }, 400); }
  const action = String(b?.action ?? "");
  const sb = svc();

  // ---- 定期ジョブ（service_role／cronの合言葉 専用）: 片付け・移動前のSlack通知 ----
  if (action === "cleanup" || action === "travel_notify_tick") {
    const key = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
    const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const secret = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();   // cronからは既存の x-notify-secret で呼ぶ（pending-reminders と同じ方式）
    const hdr = (req.headers.get("x-notify-secret") ?? "").trim();
    const same = (a: string, b: string) => a.length === b.length && a.length > 0 && [...a].reduce((r, c, i) => r | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
    if (!(same(auth, key) || same(hdr, secret))) return jsonRes(req, { error: "forbidden" }, 403);
    if (action === "travel_notify_tick") return jsonRes(req, await travelNotifyTick(sb));
    const { data: links } = await sb.from("google_calendar_links").select("user_id,token_cipher,key_version");
    let removed = 0;
    for (const l of links ?? []) {
      if (await userStillAllowed(sb, l.user_id)) continue;
      try { await revokeToken(await decryptToken(l.token_cipher, l.key_version)); } catch (_) { /* 失効に失敗しても行は削除する */ }
      await sb.from("google_calendar_links").delete().eq("user_id", l.user_id);
      await audit(sb, l.user_id, "auto_revoke"); removed++;
    }
    return jsonRes(req, { ok: true, removed });
  }

  const { caller, error, status } = await requireCaller(req);
  if (!caller) return jsonRes(req, { error }, status ?? 401);

  // 状態の確認（Googleへは通信しない）
  if (action === "status") {
    const { data: link } = await sb.from("google_calendar_links").select("google_email,shift_calendar_id,shift_sync_enabled,connected_at,scopes").eq("user_id", caller.id).maybeSingle();
    return jsonRes(req, { connected: !!link, peer_view_ok: !!link && String(link.scopes ?? "").split(" ").includes(PEER_SCOPE), google_email: link?.google_email ?? null, has_shift_calendar: !!link?.shift_calendar_id, shift_sync_enabled: !!link?.shift_sync_enabled, connected_at: link?.connected_at ?? null });
  }
  // 接続解除（Google側の失効→行の削除。専用カレンダーも消すか選べる）
  if (action === "disconnect") {
    const { data: link } = await sb.from("google_calendar_links").select("*").eq("user_id", caller.id).maybeSingle();
    if (!link) return jsonRes(req, { ok: true });
    try {
      const refresh = await decryptToken(link.token_cipher, link.key_version);
      if (b.deleteShiftCalendar && link.shift_calendar_id) {
        const r = await refreshAccessToken(refresh);
        if (r.ok) await gcal(r.token!, `/calendars/${encodeURIComponent(link.shift_calendar_id)}`, { method: "DELETE" });
      }
      await revokeToken(refresh);
    } catch (_) { /* 失効に失敗しても行は削除する */ }
    await sb.from("google_calendar_links").delete().eq("user_id", caller.id);
    await audit(sb, caller.id, "disconnect", { deleteShiftCalendar: !!b.deleteShiftCalendar });
    return jsonRes(req, { ok: true });
  }

  // ---- よく使う場所（会社共有。「事務所」などの名前で場所の候補に出す）----
  if (action === "saved_places_list") {
    const { data } = await sb.from("google_calendar_saved_places").select("id,name,address,place_id,created_by").order("created_at");
    return jsonRes(req, { places: (data ?? []).map((x: any) => ({ id: x.id, name: x.name, address: x.address, placeId: x.place_id ?? "", canDelete: caller.is_master || x.created_by === caller.id })) });
  }
  if (action === "saved_place_add") {
    const name = s200(b.name, 60).trim(), address = s200(b.address, 300).trim(), pid = String(b.placeId ?? "");
    if (!name || !address) return jsonRes(req, { error: "名前と場所を入れてください" }, 400);
    if (pid && !PLACE_ID_RE.test(pid)) return jsonRes(req, { error: "場所の情報が正しくありません" }, 400);
    const { count } = await sb.from("google_calendar_saved_places").select("id", { count: "exact", head: true });
    if ((count ?? 0) >= 200) return jsonRes(req, { error: "登録できる数の上限です。使わない場所を削除してください" }, 400);
    const { error: ie } = await sb.from("google_calendar_saved_places").insert({ name, address, place_id: pid || null, created_by: caller.id });
    if (ie) return jsonRes(req, { error: String(ie.code) === "23505" ? "同じ名前がすでに登録されています" : "登録できませんでした" }, 400);
    await audit(sb, caller.id, "saved_place_add");
    return jsonRes(req, { ok: true });
  }
  if (action === "saved_place_delete") {
    const id = String(b.id ?? "");
    if (!/^[0-9a-f-]{36}$/.test(id)) return jsonRes(req, { error: "指定が正しくありません" }, 400);
    const { data: row } = await sb.from("google_calendar_saved_places").select("created_by").eq("id", id).maybeSingle();
    if (!row) return jsonRes(req, { ok: true });
    if (!(caller.is_master || row.created_by === caller.id)) return jsonRes(req, { error: "削除できるのは、登録した本人かマスターだけです" }, 403);
    await sb.from("google_calendar_saved_places").delete().eq("id", id);
    await audit(sb, caller.id, "saved_place_delete");
    return jsonRes(req, { ok: true });
  }

  // ---- 場所の候補（Googleの地図と同じ候補・Places API(新)。APIキーはサーバーだけが持ち、画面・戻り値・ログに出さない）----
  if (action === "place_suggest" || action === "place_pick") {
    const key = (Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "").trim();
    if (!key) return jsonRes(req, { error: "場所の候補はまだ使えません" }, 503);
    const tok = String(b.sessionToken ?? "");
    const sessionToken = /^[A-Za-z0-9_-]{8,64}$/.test(tok) ? tok : undefined;   // 入力→選択までを1つの課金単位にまとめる
    if (action === "place_suggest") {
      const q = String(b.query ?? "").trim().slice(0, 100);
      if (q.length < 2) return jsonRes(req, { suggestions: [] });
      const r = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key },
        body: JSON.stringify({ input: q, languageCode: "ja", regionCode: "JP", ...(sessionToken ? { sessionToken } : {}) }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return jsonRes(req, { error: "場所の候補を取得できませんでした" }, 502);
      const out = (j.suggestions ?? []).filter((x: any) => x.placePrediction).slice(0, 6).map((x: any) => {
        const pp = x.placePrediction;
        return { placeId: pp.placeId, main: pp.structuredFormat?.mainText?.text ?? pp.text?.text ?? "", secondary: pp.structuredFormat?.secondaryText?.text ?? "" };
      });
      return jsonRes(req, { suggestions: out });
    }
    const pid = String(b.placeId ?? "");
    if (!/^[A-Za-z0-9_-]{10,300}$/.test(pid)) return jsonRes(req, { error: "場所が正しくありません" }, 400);
    const q = new URLSearchParams({ languageCode: "ja", ...(sessionToken ? { sessionToken } : {}) });
    const r = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(pid)}?${q}`, { headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "displayName,formattedAddress" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return jsonRes(req, { error: "場所の情報を取得できませんでした" }, 502);
    return jsonRes(req, { placeId: pid, name: j.displayName?.text ?? "", address: String(j.formattedAddress ?? "").replace(/^日本、?\s*/, "") });
  }

  // ---- 移動時間の予測（その日その時間の経路検索）: 行き=予定の開始に着く／帰り=予定の終了に出る ----
  if (action === "route_estimate") {
    const key = (Deno.env.get("GOOGLE_ROUTES_API_KEY") ?? Deno.env.get("GOOGLE_PLACES_API_KEY") ?? "").trim();   // 経路検索専用の鍵があればそれを使う
    if (!key) return jsonRes(req, { error: "移動時間の予測はまだ使えません", code: "routes_off" }, 503);
    const o = routePoint(b.from), d = routePoint(b.to);
    if (!o || !d) return jsonRes(req, { error: "出発地と場所を入れてください" }, 400);
    const mode = "drive";   // 社長指定: 車のみ（電車・バスは使わない）
    const avoid = !!b.avoidHighways;
    const arrive = typeof b.arriveAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(b.arriveAt);
    const at = String(arrive ? b.arriveAt : b.departAt ?? "");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at)) return jsonRes(req, { error: "日時が正しくありません" }, 400);
    const f = futureMs(jstMs(at));
    let r;
    if (arrive && mode === "drive") {   // 車は「到着時刻」を直接指定できないため、いったん30分前出発で調べ、出た所要時間で出発時刻を取り直す
      const first = await routeOnce(key, o, d, mode, new Date(f.ms - 30 * 60000).toISOString(), false, avoid);
      r = first.ok ? await routeOnce(key, o, d, mode, new Date(Math.max(f.ms - first.sec * 1000, Date.now() + 120000)).toISOString(), false, avoid) : first;
    } else r = await routeOnce(key, o, d, mode, new Date(f.ms).toISOString(), arrive, avoid);
    if (!r.ok) {
      if (r.denied) return jsonRes(req, { error: "移動時間の予測には、Googleの設定（経路検索の有効化）が必要です", code: "routes_off", reason: (r as any).reason ?? "", gmsg: (r as any).gmsg ?? "" }, 503);
      return jsonRes(req, { error: "経路が見つかりませんでした。場所の書き方を変えてみてください", reason: (r as any).reason ?? "" }, r.status === 404 ? 404 : 502);
    }
    const exact = Math.max(1, Math.round(r.sec / 60));
    return jsonRes(req, { minutes: Math.min(300, Math.ceil(exact / 5) * 5), exact, mode, avoidHighways: avoid, approx: f.approx });
  }

  const p = await prepare(sb, caller.id);
  if (p.err) return jsonRes(req, { error: p.err.msg }, p.err.status);
  const { link, token } = p as { link: any; token: string };
  const which = String(b.calendar ?? "primary");

  if (action === "ensure_shift_calendar") {
    if (link.shift_calendar_id) return jsonRes(req, { ok: true, created: false });
    const r = await gcal(token, "/calendars", { method: "POST", body: JSON.stringify({ summary: SHIFT_CALENDAR_NAME, timeZone: "Asia/Tokyo", description: "N-Styleポータルのシフト（自動で入ります）" }) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    await sb.from("google_calendar_links").update({ shift_calendar_id: r.body.id, updated_at: new Date().toISOString() }).eq("user_id", caller.id);
    await audit(sb, caller.id, "shift_calendar_create");
    return jsonRes(req, { ok: true, created: true });
  }

  // 共有された人の予定を見る（読み取りのみ）。相手は「カレンダーをつないでいる有効な対象者」に限り、見られるかどうかはGoogle側の共有設定で決まる
  if (action === "list_peer_events") {
    if (!String(link.scopes ?? "").split(" ").includes(PEER_SCOPE)) return jsonRes(req, { error: "他の人のカレンダーを見るには、もう一度つなぎ直してください", reauth: true }, 409);
    const uid = String(b.userId ?? "");
    if (uid === caller.id) return jsonRes(req, { error: "自分の予定は「自分のカレンダー」で見られます" }, 400);
    const { data: pl } = await sb.from("google_calendar_links").select("google_email").eq("user_id", uid).maybeSingle();
    if (!pl || !(await userStillAllowed(sb, uid))) return jsonRes(req, { error: "その人はまだカレンダーをつないでいません" }, 404);
    const tmin = String(b.timeMin ?? ""), tmax = String(b.timeMax ?? "");
    if (!/^\d{4}-\d{2}-\d{2}T/.test(tmin) || !/^\d{4}-\d{2}-\d{2}T/.test(tmax)) return jsonRes(req, { error: "期間が正しくありません" }, 400);
    const q = new URLSearchParams({ timeMin: tmin, timeMax: tmax, singleEvents: "true", orderBy: "startTime", maxResults: "250" });
    const r = await gcal(token, `/calendars/${encodeURIComponent(String(pl.google_email).toLowerCase())}/events?${q}`);
    // 持ち主が「編集を許可」した予定（参加者として追加された予定）だけは、持ち主の接続で中身を読んで、編集できるものとして返す
    const me = String(link.google_email ?? "").toLowerCase();
    const allowed: any[] = [], viewOnly: any[] = [];
    const op = await prepare(sb, uid);
    if (!op.err) {
      const orr = await gcal(op.token!, `/calendars/primary/events?${q}`);
      const { data: gr } = await sb.from("google_calendar_add_grants").select("owner_user_id").eq("owner_user_id", uid).eq("target_user_id", caller.id).maybeSingle();
      if (orr.ok) for (const e of orr.body.items ?? []) {
        if (peerAllowed(e, me, !!gr && e.extendedProperties?.private?.nsCreatedBy === caller.id) && peerEditable(e)) allowed.push(e);
        else if (e.status !== "cancelled" && e.start && !e.extendedProperties?.private?.nsTravelFor && String(e.extendedProperties?.private?.nsViewers ?? "").split(",").includes(caller.id)) viewOnly.push(e);   // 持ち主が「中身だけ見せる」にした予定（見るだけ）
      }
    }
    if (!r.ok && !allowed.length && !viewOnly.length) {
      if (r.status === 403 || r.status === 404) return jsonRes(req, { error: "この人のカレンダーは、まだあなたに共有されていません（相手が「共有」で追加すると見られます）", notShared: true }, 403);
      const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status);
    }
    await audit(sb, caller.id, "peer_view", { target_user: uid });
    const ms = (x: any) => x?.dateTime ? Date.parse(x.dateTime) : String(x?.date ?? "");
    const slot = (e: any) => `${ms(e.start)}|${ms(e.end)}`;
    const okSlots = new Set([...allowed, ...viewOnly].map(slot));
    const shape = (e: any, editable: boolean) => ({ id: e.id, summary: e.summary ?? "(予定あり)", description: e.description ?? "", location: e.location ?? "", start: e.start, end: e.end, colorId: e.colorId ?? "", editable });
    const base0 = r.ok ? (r.body.items ?? []).filter((e: any) => !e.extendedProperties?.private?.nsTravelFor && !okSlots.has(slot(e))).map((e: any) => shape(e, false)) : [];
    return jsonRes(req, { events: [...base0, ...allowed.map((e: any) => shape(e, true)), ...viewOnly.map((e: any) => shape(e, false))] });
  }

  // ---- 共有された人による編集（代理編集）----
  if (action === "peer_edit_status" || action === "peer_event" || action === "peer_update_event" || action === "peer_travel_set" || action === "peer_create_event") {
    const uid = String(b.userId ?? "");
    const ctx = await peerCtx(sb, caller.id, link, uid);
    if ("err" in ctx) {
      if (action === "peer_edit_status") return jsonRes(req, { canEdit: false, reason: ctx.err.msg });   // 状態の確認は、できなくてもエラーにしない
      return jsonRes(req, { error: ctx.err.msg }, ctx.err.status);
    }
    if (action === "peer_edit_status") return jsonRes(req, { canEdit: true, canAdd: ctx.grant });
    if (action === "peer_create_event") {   // 許可された人が、持ち主のメインの予定表に予定を追加する（家族などに共有している予定表にも、そのまま出る）
      if (!ctx.grant) return jsonRes(req, { error: "この人のカレンダーへの予定の追加は、許可されていません（持ち主が「予定の追加を許可」にすると使えます）" }, 403);
      const eb = eventBody(b); if (!eb.ok) return jsonRes(req, { error: eb.msg }, 400);
      const nv = eb.v; nv.visibility = "default"; nv.extendedProperties.private.nsCreatedBy = caller.id;
      const body = { ...nv }; pruneNulls(body, null);
      const r = await gcal(ctx.token, `${ctx.base}/events?sendUpdates=none`, { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
      const timed = !!nv.start?.dateTime;
      const nb = timed ? mins(b.travelBefore) : 0, na = timed ? mins(b.travelAfter) : 0;
      const tOk = (nb || na) ? await syncTravel(ctx.token, ctx.base, r.body.id, nv, nb, na) : true;
      const lines = [`• 日時: ${whenJp(nv.start, nv.end, true)}`, ...(nv.location ? [`• ${nv.extendedProperties.private.nsMode === "online" ? "会議のURL" : "場所"}: ${slackT(nv.location, 120)}`] : []), ...(nv.description ? [`• メモ: ${slackT(nv.description, 60)}`] : []), ...(nb ? [`• 移動（前）: ${nb}分`] : []), ...(na ? [`• 移動（後）: ${na}分`] : [])];
      const notified = await notifyOwnerOfEdit(sb, ctx, caller.id, r.body.id, nv.summary ?? "", lines, "create");
      await audit(sb, caller.id, "peer_create_event", { owner: ctx.ownerId, notified });
      return jsonRes(req, { ok: true, id: r.body.id, travelOk: tOk, notified, ownerName: ctx.ownerName });
    }
    const eid = String(b.eventId ?? "");
    if (!/^[A-Za-z0-9_-]{5,1024}$/.test(eid)) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const mr = await gcal(ctx.token, `${ctx.base}/events/${encodeURIComponent(eid)}`);
    if (!mr.ok) { const e = gErr(mr); return jsonRes(req, { error: e.msg }, e.status); }
    const cur = mr.body;
    if (!peerAllowed(cur, String(link.google_email ?? "").toLowerCase(), ctx.grant && cur.extendedProperties?.private?.nsCreatedBy === caller.id)) return jsonRes(req, { error: "この予定は、編集が許可されていません（持ち主が、あなたに編集を許可した予定だけ、編集できます）" }, 403);
    if (!peerEditable(cur)) return jsonRes(req, { error: "この予定は、編集できません（非公開の予定、または移動の予定です）" }, 403);
    const curTv = await currentTravel(ctx.token, ctx.base, eid);
    if (action === "peer_event") {
      const pr = cur.extendedProperties?.private ?? {};
      return jsonRes(req, { event: { id: cur.id, summary: cur.summary ?? "", description: cur.description ?? "", location: cur.location ?? "", start: cur.start, end: cur.end, colorId: cur.colorId ?? "", mode: pr.nsMode ?? "", placeId: pr.nsPlaceId ?? "", fromText: pr.nsFrom ?? "", homeText: pr.nsHome ?? "", visibility: cur.visibility ?? "default", __tv: curTv }, ownerName: ctx.ownerName });
    }
    if (action === "peer_travel_set") {
      if (!cur.start?.dateTime) return jsonRes(req, { error: "終日の予定には移動時間を入れられません" }, 400);
      const nb = b.travelBefore === undefined ? curTv.before : mins(b.travelBefore), na = b.travelAfter === undefined ? curTv.after : mins(b.travelAfter);
      const ok = await syncTravel(ctx.token, ctx.base, eid, { summary: cur.summary ?? "(予定あり)", start: cur.start, end: cur.end, visibility: cur.visibility ?? "default" }, nb, na);
      const lines = diffLines(cur, cur, curTv, { before: nb, after: na });
      const notified = await notifyOwnerOfEdit(sb, ctx, caller.id, eid, cur.summary ?? "", lines);
      await audit(sb, caller.id, "peer_travel_set", { owner: ctx.ownerId, notified });
      return jsonRes(req, { ok: true, travelOk: ok, notified, ownerName: ctx.ownerName });
    }
    // peer_update_event
    const eb = eventBody(b); if (!eb.ok) return jsonRes(req, { error: eb.msg }, 400);
    const nv = eb.v; delete nv.visibility;   // 公開範囲は、持ち主だけが変えられる
    nv.visibility = cur.visibility ?? "default";
    const body = { ...nv }; delete body.visibility; pruneNulls(body, cur);
    const r = await gcal(ctx.token, `${ctx.base}/events/${encodeURIComponent(eid)}`, { method: "PATCH", body: JSON.stringify(body) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    const timed = !!nv.start?.dateTime;
    const newTv = { before: timed && b.travelBefore !== undefined ? mins(b.travelBefore) : (timed ? curTv.before : 0), after: timed && b.travelAfter !== undefined ? mins(b.travelAfter) : (timed ? curTv.after : 0) };
    const tOk = await syncTravel(ctx.token, ctx.base, eid, nv, newTv.before, newTv.after);
    const lines = diffLines(cur, nv, curTv, newTv);
    const notified = await notifyOwnerOfEdit(sb, ctx, caller.id, eid, nv.summary ?? "", lines);
    await audit(sb, caller.id, "peer_update_event", { owner: ctx.ownerId, notified, changes: lines.length });
    return jsonRes(req, { ok: true, travelOk: tOk, notified, changed: lines.length, ownerName: ctx.ownerName });
  }

  const id = calId(link, which);
  if (!id) return jsonRes(req, { error: which === "shift" ? "専用カレンダーがまだありません" : "カレンダーが正しくありません" }, 400);
  const base = `/calendars/${encodeURIComponent(id)}`;

  // よく行く場所（自動）: 自分のメインの予定表の、直近の対面の予定の場所のうち、2回以上出てきたもの（上位10）。DBには保存しない
  if (action === "frequent_places") {
    if (which !== "primary") return jsonRes(req, { places: [] });
    const now = Date.now();
    const q = new URLSearchParams({ timeMin: new Date(now - 120 * 86400000).toISOString(), timeMax: new Date(now + 30 * 86400000).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "250" });
    const r = await gcal(token, `${base}/events?${q}`);
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    const m = new Map<string, { location: string; count: number; placeId: string; last: string }>();
    for (const e of r.body.items ?? []) {
      const loc = String(e.location ?? "").trim();
      if (!loc || e.status === "cancelled" || e.extendedProperties?.private?.nsTravelFor || e.extendedProperties?.private?.nsMode === "online" || /^https?:\/\//.test(loc)) continue;
      const k = loc.toLowerCase(), cur = m.get(k), when = String(e.start?.dateTime ?? e.start?.date ?? "");
      const pid = String(e.extendedProperties?.private?.nsPlaceId ?? "");
      if (cur) { cur.count++; if (when > cur.last) { cur.last = when; if (pid) cur.placeId = pid; } } else m.set(k, { location: loc.slice(0, 300), count: 1, placeId: pid, last: when });
    }
    const places = [...m.values()].filter((x) => x.count >= 2).sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1)).slice(0, 10).map((x) => ({ location: x.location, count: x.count, placeId: PLACE_ID_RE.test(x.placeId) ? x.placeId : "" }));
    return jsonRes(req, { places });
  }
  if (action === "list_events") {
    const tmin = String(b.timeMin ?? ""), tmax = String(b.timeMax ?? "");
    if (!/^\d{4}-\d{2}-\d{2}T/.test(tmin) || !/^\d{4}-\d{2}-\d{2}T/.test(tmax)) return jsonRes(req, { error: "期間が正しくありません" }, 400);
    const q = new URLSearchParams({ timeMin: tmin, timeMax: tmax, singleEvents: "true", orderBy: "startTime", maxResults: "250" });
    const r = await gcal(token, `${base}/events?${q}`);
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    const emailToUid = new Map<string, string>();
    if ((r.body.items ?? []).some((e: any) => e.attendees?.length)) { const { data: tl } = await sb.from("google_calendar_links").select("user_id,google_email"); for (const l of tl ?? []) emailToUid.set(String(l.google_email).toLowerCase(), l.user_id); }
    return jsonRes(req, { events: (r.body.items ?? []).map((e: any) => ({ editors: (e.attendees ?? []).filter((x: any) => !x.self && !x.organizer && emailToUid.has(String(x.email ?? "").toLowerCase())).map((x: any) => emailToUid.get(String(x.email).toLowerCase())), id: e.id, summary: e.summary ?? "(無題)", description: e.description ?? "", location: e.location ?? "", start: e.start, end: e.end, status: e.status, colorId: e.colorId ?? "", mode: e.extendedProperties?.private?.nsMode ?? "", placeId: e.extendedProperties?.private?.nsPlaceId ?? "", recurringEventId: e.recurringEventId ?? "", originalStart: e.originalStartTime?.dateTime ?? e.originalStartTime?.date ?? "", notMine: !!e.organizer && !e.organizer.self, viewers: String(e.extendedProperties?.private?.nsViewers ?? "").split(",").filter((x: string) => /^[0-9a-f-]{36}$/.test(x)), fromText: e.extendedProperties?.private?.nsFrom ?? "", homeText: e.extendedProperties?.private?.nsHome ?? "", visibility: e.visibility ?? "default", travelFor: e.extendedProperties?.private?.nsTravelFor ?? "", travelKind: e.extendedProperties?.private?.nsTravelKind ?? "" })) });
  }
  if (action === "create_event" || action === "update_event") {
    const eb = eventBody(b); if (!eb.ok) return jsonRes(req, { error: eb.msg }, 400);
    const upd = action === "update_event";
    if (upd && !/^[A-Za-z0-9_-]{5,1024}$/.test(String(b.eventId ?? ""))) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const body = { ...eb.v }; if (!upd && body.colorId === null) delete body.colorId;
    let rec: string[] | undefined;
    if (!upd && b.repeat && b.repeat.freq && b.repeat.freq !== "NONE") {   // 繰り返し（定期予定）として作る
      const rr = buildRrule(b.repeat, b.allDay ? String(b.startDate ?? "") : String(b.start ?? "").slice(0, 10), !!b.allDay);
      if (!rr.ok) return jsonRes(req, { error: rr.msg }, 400);
      rec = [rr.rule]; body.recurrence = rec;
    }
    // 「中身だけ見せる（見るだけ）」の相手: 持ち主のその予定のコピーに、非公開プロパティ nsViewers として保存（他の人が主催の予定でも付けられる）
    if (which === "primary" && Array.isArray(b.viewers)) {
      const { data: vl } = await sb.from("google_calendar_links").select("user_id");
      const okIds = new Set((vl ?? []).map((l: any) => l.user_id));
      const vs: string[] = [];
      for (const x of [...new Set(b.viewers.map((y: any) => String(y)))] as string[]) if (/^[0-9a-f-]{36}$/.test(x) && x !== caller.id && okIds.has(x) && !(Array.isArray(b.editors) && b.editors.includes(x)) && await userStillAllowed(sb, x)) vs.push(x);
      body.extendedProperties.private.nsViewers = vs.length ? vs.slice(0, 10).join(",") : null;
    }
    if (!upd) pruneNulls(body, null);   // 新規では空の項目を送らない
    if (upd) { const cr = await gcal(token, `${base}/events/${encodeURIComponent(b.eventId)}`); if (cr.ok) pruneNulls(body, cr.body); }
    // 予定ごとの「中身を見せて、編集もできる人」: 参加者として追加（メールの招待は送らない）。ポータルの利用者として管理するのは、この指定の人だけ（他の参加者はそのまま残す）
    if (which === "primary" && Array.isArray(b.editors)) {
      const want = [...new Set(b.editors.map((x: any) => String(x)).filter((x: string) => /^[0-9a-f-]{36}$/.test(x) && x !== caller.id))].slice(0, 10) as string[];
      const { data: tl } = await sb.from("google_calendar_links").select("user_id,google_email");
      const known = new Map<string, string>((tl ?? []).map((l: any) => [String(l.google_email).toLowerCase(), l.user_id]));
      const wantEmails: string[] = [];
      for (const uid of want) { const l = (tl ?? []).find((z: any) => z.user_id === uid); if (l && await userStillAllowed(sb, uid)) wantEmails.push(String(l.google_email).toLowerCase()); }
      let existing: any[] = [], notMine = false;
      if (upd) {
        const er = await gcal(token, `${base}/events/${encodeURIComponent(b.eventId)}`);
        if (er.ok) { existing = er.body.attendees ?? []; notMine = !!er.body.organizer && !er.body.organizer.self; }   // 他の人が主催の予定は、参加者や編集許可を、主催者以外が変えられない（Googleの決まり）
      }
      const isPortal = (x: any) => !x.self && !x.organizer && known.has(String(x.email ?? "").toLowerCase());
      const curPortal = existing.filter(isPortal).map((x: any) => String(x.email).toLowerCase()).sort();
      const nextPortal = [...wantEmails].sort();
      const changed = curPortal.join(",") !== nextPortal.join(",");
      if (notMine && changed) return jsonRes(req, { error: "この予定は、他の人が主催の予定なので、「中身を見せて、編集もできる人」は付けられません（Googleの決まりです）。チェックを外して保存してください" }, 400);
      if (changed) {   // 変わるときだけ送る（同じ一覧を送り直すと、Googleに断られることがあるため）。今いる参加者は、返事の状態などをそのまま残す
        const list = existing.filter((x: any) => !isPortal(x) || wantEmails.includes(String(x.email).toLowerCase()));
        for (const em of wantEmails) if (!list.some((x: any) => String(x.email ?? "").toLowerCase() === em)) list.push({ email: em });
        body.attendees = list;
        body.guestsCanModify = wantEmails.length > 0;
      }
    }
    const r = await gcal(token, (upd ? `${base}/events/${encodeURIComponent(b.eventId)}` : `${base}/events`) + (Array.isArray(b.editors) ? "?sendUpdates=none" : ""), { method: upd ? "PATCH" : "POST", body: JSON.stringify(body) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    let travelOk = true;
    if (b.travelBefore !== undefined || b.travelAfter !== undefined) {
      if (upd && /^[A-Za-z0-9_-]{5,1024}$/.test(String(b.masterId ?? "")) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(b.instanceStart ?? "")) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(b.instanceEnd ?? ""))) {
        travelOk = await syncTravelInstance(token, base, String(b.masterId), r.body.id, eb.v, eb.v.start?.dateTime ? mins(b.travelBefore) : 0, eb.v.start?.dateTime ? mins(b.travelAfter) : 0, String(b.instanceStart), String(b.instanceEnd));
      } else travelOk = await syncTravel(token, base, r.body.id, eb.v, eb.v.start?.dateTime ? mins(b.travelBefore) : 0, eb.v.start?.dateTime ? mins(b.travelAfter) : 0, rec);
    }
    await audit(sb, caller.id, upd ? "event_update" : "event_create", { calendar: which });
    return jsonRes(req, { ok: true, id: r.body.id, travelOk });
  }
  // 既存の予定の「移動時間」だけを直す（中身は変えない）。途中の予定の「後」を、次の予定の「前」と重ならないように「なし」にするときなどに使う
  if (action === "travel_set") {
    const eid = String(b.eventId ?? "");
    if (which !== "primary" || !/^[A-Za-z0-9_-]{5,1024}$/.test(eid)) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const mr = await gcal(token, `${base}/events/${encodeURIComponent(eid)}`);
    if (!mr.ok) { const e = gErr(mr); return jsonRes(req, { error: e.msg }, e.status); }
    const m = mr.body;
    if (m.extendedProperties?.private?.nsTravelFor || !m.start?.dateTime) return jsonRes(req, { error: "この予定の移動時間は変えられません" }, 400);
    const cur: Record<string, number> = { before: 0, after: 0 };
    for (const t of await travelEvents(token, base, eid)) { const k = t.extendedProperties?.private?.nsTravelKind; if ((k === "before" || k === "after") && t.start?.dateTime && t.end?.dateTime) cur[k] = Math.round((Date.parse(t.end.dateTime) - Date.parse(t.start.dateTime)) / 60000); }
    const ok = await syncTravel(token, base, eid, { summary: m.summary ?? "(予定あり)", start: m.start, end: m.end, visibility: m.visibility ?? "default" },
      b.travelBefore === undefined ? cur.before : mins(b.travelBefore), b.travelAfter === undefined ? cur.after : mins(b.travelAfter));
    await audit(sb, caller.id, "travel_set", { calendar: which });
    return jsonRes(req, { ok: true, travelOk: ok });
  }
  // ---- 繰り返しの予定: もとの予定（シリーズ）を読む／すべて・これ以降を直す ----
  if (action === "event_series") {
    const mid = String(b.masterId ?? ""); if (!/^[A-Za-z0-9_-]{5,1024}$/.test(mid)) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const mr = await gcal(token, `${base}/events/${encodeURIComponent(mid)}`);
    if (!mr.ok) { const e = gErr(mr); return jsonRes(req, { error: e.msg }, e.status); }
    return jsonRes(req, { masterId: mid, repeat: parseRrule(mr.body.recurrence), start: mr.body.start, end: mr.body.end, notMine: !!mr.body.organizer && !mr.body.organizer.self });
  }
  if (action === "update_series") {
    const mid = String(b.masterId ?? ""), scope = String(b.scope ?? "");
    if (!/^[A-Za-z0-9_-]{5,1024}$/.test(mid) || !["all", "following"].includes(scope)) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const eb = eventBody(b); if (!eb.ok) return jsonRes(req, { error: eb.msg }, 400);
    const mr = await gcal(token, `${base}/events/${encodeURIComponent(mid)}`);
    if (!mr.ok) { const e = gErr(mr); return jsonRes(req, { error: e.msg }, e.status); }
    const m = mr.body, allDay = !!b.allDay, v = eb.v;
    if (m.organizer && !m.organizer.self) return jsonRes(req, { error: "他の人が主催の繰り返しの予定は、まとめては直せません（「この予定だけ」を選んでください）" }, 400);
    const mStartDate = String(m.start?.dateTime ?? m.start?.date ?? "").slice(0, 10);
    const instStart = String(allDay ? b.instanceDate ?? "" : b.instanceStart ?? "");   // いま開いている回の、もとの開始（日本時間）
    let effScope = scope;
    if (scope === "following" && instStart.slice(0, 10) <= mStartDate) effScope = "all";   // 最初の回から先は、すべてと同じ
    const delRepeat = b.repeat && b.repeat.freq === "NONE";
    if (delRepeat) return jsonRes(req, { error: "繰り返しをやめるには、予定を削除してください（「これ以降」「すべて」の削除が使えます）" }, 400);
    // 新しい開始・終了: 「すべて」は、もとの予定の開始日のまま、時刻と長さだけ反映。「これ以降」は、この回の日付から
    let start: any, end: any;
    if (allDay) {
      const days = Math.round((Date.parse(String(b.endDate) + "T00:00:00Z") - Date.parse(String(b.startDate) + "T00:00:00Z")) / 86400000);
      const sdt = effScope === "all" ? mStartDate : String(b.startDate);
      start = { date: sdt }; end = { date: new Date(Date.parse(sdt + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10) };
    } else {
      const dur = Math.round((Date.parse(String(b.end).slice(0, 16) + ":00Z") - Date.parse(String(b.start).slice(0, 16) + ":00Z")) / 60000);
      const sdt = (effScope === "all" ? mStartDate : String(b.start).slice(0, 10)) + "T" + String(b.start).slice(11, 16) + ":00";
      start = { dateTime: sdt, timeZone: "Asia/Tokyo" }; end = { dateTime: shiftLocal(sdt, dur), timeZone: "Asia/Tokyo" };
    }
    const startDateOnly = String(start.date ?? start.dateTime).slice(0, 10);
    let recNew: string[] | undefined;
    if (b.repeat && b.repeat.freq) { const rr = buildRrule(b.repeat, startDateOnly, allDay); if (!rr.ok) return jsonRes(req, { error: rr.msg }, 400); recNew = [rr.rule]; }
    const body: any = { ...v, start, end }; delete body.visibility; body.visibility = v.visibility;
    pruneNulls(body, m);
    const tb = b.travelBefore === undefined ? undefined : mins(b.travelBefore), ta = b.travelAfter === undefined ? undefined : mins(b.travelAfter);
    const curTv = await currentTravel(token, base, mid);
    if (effScope === "all") {
      if (recNew) body.recurrence = recNew;
      const r = await gcal(token, `${base}/events/${encodeURIComponent(mid)}`, { method: "PATCH", body: JSON.stringify(body) });
      if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
      const tOk = await syncTravel(token, base, mid, { summary: v.summary, start, end, visibility: v.visibility }, start.dateTime ? (tb ?? curTv.before) : 0, start.dateTime ? (ta ?? curTv.after) : 0, recNew ?? m.recurrence);
      await audit(sb, caller.id, "series_update", { scope: "all" });
      return jsonRes(req, { ok: true, id: mid, travelOk: tOk });
    }
    // これ以降: いまの繰り返しを、この回の直前で終わらせて、この回からの新しい繰り返しを作る
    const cut = endBefore(m.recurrence, instStart, allDay); if (!cut.ok) return jsonRes(req, { error: cut.msg }, 400);
    const nb2: any = { ...body, recurrence: recNew ?? m.recurrence };
    if (m.attendees?.length) { nb2.attendees = m.attendees.filter((x: any) => !x.self && !x.organizer).map((x: any) => ({ email: x.email })); nb2.guestsCanModify = !!m.guestsCanModify; }
    const mv = m.extendedProperties?.private?.nsViewers; if (mv) nb2.extendedProperties = { private: { ...nb2.extendedProperties?.private, nsViewers: mv } };
    if (nb2.extendedProperties?.private) for (const k of Object.keys(nb2.extendedProperties.private)) if (nb2.extendedProperties.private[k] === null) delete nb2.extendedProperties.private[k];
    if (nb2.colorId === null) delete nb2.colorId;
    const cr = await gcal(token, `${base}/events${nb2.attendees?.length ? "?sendUpdates=none" : ""}`, { method: "POST", body: JSON.stringify(nb2) });
    if (!cr.ok) { const e = gErr(cr); return jsonRes(req, { error: e.msg }, e.status); }
    const pr = await gcal(token, `${base}/events/${encodeURIComponent(mid)}`, { method: "PATCH", body: JSON.stringify({ recurrence: cut.rules }) });
    if (!pr.ok) { await gcal(token, `${base}/events/${encodeURIComponent(cr.body.id)}`, { method: "DELETE" }); const e = gErr(pr); return jsonRes(req, { error: e.msg }, e.status); }
    for (const t of await travelEvents(token, base, mid)) await gcal(token, `${base}/events/${encodeURIComponent(t.id)}`, { method: "PATCH", body: JSON.stringify({ recurrence: cut.rules }) });   // 前の移動も、同じ日で終わらせる
    const tOk = await syncTravel(token, base, cr.body.id, { summary: v.summary, start, end, visibility: v.visibility }, start.dateTime ? (tb ?? curTv.before) : 0, start.dateTime ? (ta ?? curTv.after) : 0, nb2.recurrence);
    await audit(sb, caller.id, "series_update", { scope: "following" });
    return jsonRes(req, { ok: true, id: cr.body.id, travelOk: tOk });
  }
  if (action === "delete_event") {
    const eid = String(b.eventId ?? ""), scope = String(b.scope ?? "this"), mid = String(b.masterId ?? "");
    if (!/^[A-Za-z0-9_-]{5,1024}$/.test(eid)) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    if (mid && !/^[A-Za-z0-9_-]{5,1024}$/.test(mid)) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const delOk = async (r: any) => { if (!r.ok && r.status !== 410) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); } return null; };
    if (mid && scope === "all") {   // 繰り返しのすべて: もとの予定と、移動の繰り返しも消す
      for (const t of await travelEvents(token, base, mid)) await gcal(token, `${base}/events/${encodeURIComponent(t.id)}`, { method: "DELETE" });
      const er = await delOk(await gcal(token, `${base}/events/${encodeURIComponent(mid)}`, { method: "DELETE" })); if (er) return er;
      await audit(sb, caller.id, "event_delete", { calendar: which, scope: "all" }); return jsonRes(req, { ok: true });
    }
    if (mid && scope === "following") {   // これ以降: もとの繰り返しを、この回の直前で終わらせる（最初の回なら、すべて削除）
      const instStart = String(b.allDay ? b.instanceDate ?? "" : b.instanceStart ?? "");
      const mr = await gcal(token, `${base}/events/${encodeURIComponent(mid)}`);
      if (!mr.ok) { const e = gErr(mr); return jsonRes(req, { error: e.msg }, e.status); }
      const mStartDate = String(mr.body.start?.dateTime ?? mr.body.start?.date ?? "").slice(0, 10);
      if (instStart.slice(0, 10) <= mStartDate) {
        for (const t of await travelEvents(token, base, mid)) await gcal(token, `${base}/events/${encodeURIComponent(t.id)}`, { method: "DELETE" });
        const er = await delOk(await gcal(token, `${base}/events/${encodeURIComponent(mid)}`, { method: "DELETE" })); if (er) return er;
      } else {
        const cut = endBefore(mr.body.recurrence, instStart, !!b.allDay); if (!cut.ok) return jsonRes(req, { error: cut.msg }, 400);
        const pr = await gcal(token, `${base}/events/${encodeURIComponent(mid)}`, { method: "PATCH", body: JSON.stringify({ recurrence: cut.rules }) });
        if (!pr.ok) { const e = gErr(pr); return jsonRes(req, { error: e.msg }, e.status); }
        for (const t of await travelEvents(token, base, mid)) await gcal(token, `${base}/events/${encodeURIComponent(t.id)}`, { method: "PATCH", body: JSON.stringify({ recurrence: cut.rules }) });
      }
      await audit(sb, caller.id, "event_delete", { calendar: which, scope: "following" }); return jsonRes(req, { ok: true });
    }
    if (mid) {   // この予定だけ（繰り返しの1回）: その回と、同じ日の移動の回も消す
      const st = String(b.instanceStart ?? "").slice(0, 16), en = String(b.instanceEnd ?? "").slice(0, 16);
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(st) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(en)) {
        for (const t of await travelEvents(token, base, mid)) {
          const kind = t.extendedProperties?.private?.nsTravelKind;
          if (kind !== "before" && kind !== "after") continue;
          const i = await travelInstanceFor(token, base, t.id, kind, st, en);
          if (i) await gcal(token, `${base}/events/${encodeURIComponent(i.id)}`, { method: "DELETE" });
        }
      }
    } else {
      for (const t of await travelEvents(token, base, eid)) await gcal(token, `${base}/events/${encodeURIComponent(t.id)}`, { method: "DELETE" }); // 連動する移動の予定も消す
    }
    const er = await delOk(await gcal(token, `${base}/events/${encodeURIComponent(eid)}`, { method: "DELETE" })); if (er) return er;
    await audit(sb, caller.id, "event_delete", { calendar: which });
    return jsonRes(req, { ok: true });
  }

  // ---- 共有 ----
  // 共有先の候補: カレンダーをつないでいる、有効な対象ロールの人（本人は除く）。メールは返さない（名前と役職だけ）
  if (action === "share_targets") {
    const { data: links } = await sb.from("google_calendar_links").select("user_id").neq("user_id", caller.id);
    const ids = (links ?? []).map((l: any) => l.user_id);
    if (!ids.length) return jsonRes(req, { targets: [] });
    const { data: us } = await sb.from("users").select("id,name,role,is_active,is_master").in("id", ids);
    const targets = (us ?? []).filter((u: any) => u.is_active && (u.is_master || ["CEO", "HQ", "TEAM"].includes(u.role)))
      .map((u: any) => ({ userId: u.id, name: u.name, role: u.role })).sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), "ja"));
    return jsonRes(req, { targets });
  }
  if (action === "acl_list") {
    const r = await gcal(token, `${base}/acl`);
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    const items = (r.body.items ?? []).filter((x: any) => x.scope?.type === "user");
    const { data: ls } = await sb.from("google_calendar_links").select("user_id,google_email");
    const uidOf = new Map<string, string>((ls ?? []).map((l: any) => [String(l.google_email).toLowerCase(), l.user_id]));
    const ids = items.map((x: any) => uidOf.get(String(x.scope.value).toLowerCase())).filter(Boolean) as string[];
    const { data: nt } = ids.length ? await sb.from("google_calendar_travel_notify").select("target_user_id,only_at_work").eq("owner_user_id", caller.id).in("target_user_id", ids) : { data: [] };
    const { data: sl } = ids.length ? await sb.from("user_slack").select("user_id").in("user_id", ids) : { data: [] };
    const { data: ag } = ids.length ? await sb.from("google_calendar_add_grants").select("target_user_id").eq("owner_user_id", caller.id).in("target_user_id", ids) : { data: [] };
    const aset = new Set((ag ?? []).map((x: any) => x.target_user_id));
    const nset = new Set((nt ?? []).map((x: any) => x.target_user_id)), sset = new Set((sl ?? []).map((x: any) => x.user_id));
    return jsonRes(req, { canNotify: which === "primary", rules: items.map((x: any) => { const uid = uidOf.get(String(x.scope.value).toLowerCase()); return { id: x.id, email: x.scope.value, role: x.role, userId: uid ?? null, slack: !!uid && sset.has(uid), notify: !!uid && nset.has(uid), onlyAtWork: !!uid && (nt ?? []).some((x: any) => x.target_user_id === uid && x.only_at_work !== false), canAdd: !!uid && aset.has(uid) }; }) });
  }
  // 移動前のSlack通知の相手を選ぶ（メインの予定表を共有している人で、Slackと紐付いている人だけ）
  if (action === "notify_set") {
    const uid = String(b.userId ?? "");
    if (which !== "primary") return jsonRes(req, { error: "移動前の通知は、メインの予定表だけです" }, 400);
    if (!b.enabled) { await sb.from("google_calendar_travel_notify").delete().eq("owner_user_id", caller.id).eq("target_user_id", uid); await audit(sb, caller.id, "notify_off", { target_user: uid }); return jsonRes(req, { ok: true }); }
    const { data: tl } = await sb.from("google_calendar_links").select("google_email").eq("user_id", uid).maybeSingle();
    if (!tl || uid === caller.id || !(await userStillAllowed(sb, uid))) return jsonRes(req, { error: "その人には設定できません" }, 400);
    const ar = await gcal(token, `${base}/acl`);
    const rule = ar.ok ? (ar.body.items ?? []).find((x: any) => x.scope?.type === "user" && String(x.scope.value).toLowerCase() === String(tl.google_email).toLowerCase()) : null;
    if (!rule) return jsonRes(req, { error: "先に、この人に予定表を共有してください" }, 400);
    const { data: sl } = await sb.from("user_slack").select("user_id").eq("user_id", uid).maybeSingle();
    if (!sl) return jsonRes(req, { error: "この人はまだSlackと紐付いていないため、通知を送れません" }, 400);
    const onlyAtWork = b.onlyAtWork !== false;
    await sb.from("google_calendar_travel_notify").upsert({ owner_user_id: caller.id, target_user_id: uid, only_at_work: onlyAtWork });
    await audit(sb, caller.id, "notify_on", { target_user: uid, only_at_work: onlyAtWork });
    let note = "";
    if (onlyAtWork) { const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10); const { data: ar0 } = await sb.from("attendance_records").select("work_date").eq("user_id", uid).gte("work_date", since).limit(1); if (!(ar0 ?? []).length) note = "この人は、最近のスマレジの打刻の記録が見つからないため、「出社中だけ」だと通知が出ない可能性があります"; }
    return jsonRes(req, { ok: true, note });
  }
  // 「この人は、私のカレンダーに予定を追加できる」の許可（共有している人だけ・持ち主だけが変えられる）
  if (action === "add_grant_set") {
    const uid = String(b.userId ?? "");
    if (which !== "primary") return jsonRes(req, { error: "予定の追加の許可は、メインの予定表だけです" }, 400);
    if (!b.enabled) { await sb.from("google_calendar_add_grants").delete().eq("owner_user_id", caller.id).eq("target_user_id", uid); await audit(sb, caller.id, "add_grant_off", { target_user: uid }); return jsonRes(req, { ok: true }); }
    const { data: tl } = await sb.from("google_calendar_links").select("google_email").eq("user_id", uid).maybeSingle();
    if (!tl || uid === caller.id || !(await userStillAllowed(sb, uid))) return jsonRes(req, { error: "その人には設定できません" }, 400);
    const ar = await gcal(token, `${base}/acl`);
    const rule = ar.ok ? (ar.body.items ?? []).find((x: any) => x.scope?.type === "user" && String(x.scope.value).toLowerCase() === String(tl.google_email).toLowerCase()) : null;
    if (!rule) return jsonRes(req, { error: "先に、この人に予定表を共有してください" }, 400);
    await sb.from("google_calendar_add_grants").upsert({ owner_user_id: caller.id, target_user_id: uid });
    await audit(sb, caller.id, "add_grant_on", { target_user: uid });
    return jsonRes(req, { ok: true });
  }
  if (action === "acl_add") {
    let email = String(b.email ?? "").trim().toLowerCase();
    const role = String(b.role ?? "");
    let targetUserId: string | null = null;
    if (b.userId) {   // 名前から選んだ場合: その人がカレンダーをつないでいるGoogleアカウントへ共有する（有効な対象者に限る）
      const uid = String(b.userId);
      const { data: tl } = await sb.from("google_calendar_links").select("google_email").eq("user_id", uid).maybeSingle();
      if (!tl || !(await userStillAllowed(sb, uid))) return jsonRes(req, { error: "その人にはまだ共有できません" }, 400);
      email = String(tl.google_email).toLowerCase(); targetUserId = uid;
    }
    if (!SHARE_ROLES.includes(role)) return jsonRes(req, { error: "権限は「予定ありだけ」「予定の中身も見られる」「編集もできる」から選んでください" }, 400);
    if (!emailAllowed(email)) return jsonRes(req, { error: "会社のメールアドレス以外には共有できません" }, 400);
    if (email === String(link.google_email).toLowerCase()) return jsonRes(req, { error: "自分には共有できません" }, 400);
    // 共有先は、有効なポータル利用者のメールだけ
    const target = targetUserId ? { id: targetUserId }
      : (await sb.from("users").select("id").ilike("email", email.replace(/[\\%_]/g, "\\$&")).eq("is_active", true).maybeSingle()).data;
    if (!target) return jsonRes(req, { error: "ポータルの利用者として登録されているメールアドレスだけに共有できます" }, 400);
    const r = await gcal(token, `${base}/acl`, { method: "POST", body: JSON.stringify({ role, scope: { type: "user", value: email } }) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    await audit(sb, caller.id, "acl_add", { calendar: which, target_domain: domainOf(email), target_user: target.id, role });
    let notifyNote = "";
    if (b.notify && which === "primary") {   // 共有と同時に「移動前にSlackで知らせる」を選んだ場合
      const { data: sl } = await sb.from("user_slack").select("user_id").eq("user_id", target.id).maybeSingle();
      if (sl) { await sb.from("google_calendar_travel_notify").upsert({ owner_user_id: caller.id, target_user_id: target.id, only_at_work: true }); await audit(sb, caller.id, "notify_on", { target_user: target.id }); }
      else notifyNote = "この人はまだSlackと紐付いていないため、移動前の通知は設定できませんでした";
    }
    return jsonRes(req, { ok: true, notifyNote });
  }
  // 共有の権限を変える（ownerへの変更・ownerの変更は不可）
  if (action === "acl_update") {
    const rid = String(b.ruleId ?? ""), role = String(b.role ?? "");
    if (!/^user:[^\s/]{3,200}$/.test(rid)) return jsonRes(req, { error: "共有設定が正しくありません" }, 400);
    if (!SHARE_ROLES.includes(role)) return jsonRes(req, { error: "権限が正しくありません" }, 400);
    const cur = await gcal(token, `${base}/acl/${encodeURIComponent(rid)}`);
    if (!cur.ok) { const e = gErr(cur); return jsonRes(req, { error: e.msg }, e.status); }
    if (cur.body?.role === "owner" || cur.body?.scope?.type !== "user") return jsonRes(req, { error: "この共有は変更できません" }, 400);
    const r = await gcal(token, `${base}/acl/${encodeURIComponent(rid)}`, { method: "PATCH", body: JSON.stringify({ role }) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    await audit(sb, caller.id, "acl_update", { calendar: which, role });
    return jsonRes(req, { ok: true });
  }
  if (action === "acl_remove") {
    { const em0 = String(b.ruleId ?? "").slice(5).toLowerCase(); const { data: tl0 } = await sb.from("google_calendar_links").select("user_id").ilike("google_email", em0.replace(/[\\%_]/g, "\\$&")).maybeSingle(); if (tl0) await sb.from("google_calendar_add_grants").delete().eq("owner_user_id", caller.id).eq("target_user_id", tl0.user_id); }   // 共有を外したら、追加の許可も外す
    const rid = String(b.ruleId ?? "");
    if (!/^user:[^\s/]{3,200}$/.test(rid)) return jsonRes(req, { error: "共有設定が正しくありません" }, 400);
    const r = await gcal(token, `${base}/acl/${encodeURIComponent(rid)}`, { method: "DELETE" });
    if (!r.ok && r.status !== 404 && r.status !== 410) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    const em = rid.slice(5).toLowerCase();   // 共有を外したら、その人への移動前通知も止める
    const { data: tl2 } = await sb.from("google_calendar_links").select("user_id").ilike("google_email", em.replace(/[\\%_]/g, "\\$&")).maybeSingle();
    if (tl2) await sb.from("google_calendar_travel_notify").delete().eq("owner_user_id", caller.id).eq("target_user_id", tl2.user_id);
    await audit(sb, caller.id, "acl_remove", { calendar: which });
    return jsonRes(req, { ok: true });
  }
  return jsonRes(req, { error: "不明な操作です" }, 400);
});
