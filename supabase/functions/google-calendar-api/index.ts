// Googleカレンダー連携: 予定・共有・接続状態の操作（担当F・2026-12-14）
// POST { action, ... }。操作できるカレンダーは「本人のメイン(primary)」と「本人の専用N-Styleシフト(shift)」だけ。
// 呼んだ人の確認・ロール判定・共有先の判定は、すべてこのEF内（サーバー側）で行う。トークンは戻り値・ログに出さない。
// action=cleanup は service_role 専用（無効化・退職・対象ロールから外れた人の接続をGoogle側で失効→削除。毎時のcronから）。
// デプロイ: supabase functions deploy google-calendar-api --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc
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
const gErr = (r: { status: number; body: any }) => ({ status: r.status === 404 ? 404 : r.status >= 500 ? 502 : 400, msg: String(r.body?.error?.message ?? "Googleがエラーを返しました").slice(0, 200) });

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
  const pid = String(b.placeId ?? "");
  if (pid && !/^[A-Za-z0-9_-]{10,300}$/.test(pid)) return { ok: false, msg: "場所の情報が正しくありません" };
  v.extendedProperties = { private: { nsMode: mode, nsPlaceId: mode === "inperson" && pid ? pid : null } };   // 場所の候補から選んだときのGoogleのPlace ID（次の移動先の通知などで使う）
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
function travelBody(kind: "before" | "after", mainId: string, title: string, start: string, end: string, m: number) {
  const st = kind === "before" ? shiftLocal(start, -m) : end.slice(0, 16) + ":00";   // 前=開始のm分前から開始まで／後=終了からm分間
  const en = kind === "before" ? start.slice(0, 16) + ":00" : shiftLocal(end, m);
  return {
    summary: `🚗 移動（${title}${kind === "before" ? "へ" : "から"}）`, colorId: TRAVEL_COLOR,
    start: { dateTime: st, timeZone: "Asia/Tokyo" }, end: { dateTime: en, timeZone: "Asia/Tokyo" },
    extendedProperties: { private: { nsTravelFor: mainId, nsTravelKind: kind } },
  };
}
async function travelEvents(token: string, base: string, mainId: string): Promise<any[]> {
  const q = new URLSearchParams({ privateExtendedProperty: `nsTravelFor=${mainId}`, maxResults: "10" });
  const r = await gcal(token, `${base}/events?${q}`);
  return r.ok ? (r.body.items ?? []) : [];
}
async function syncTravel(token: string, base: string, mainId: string, v: any, before: number, after: number): Promise<boolean> {
  let ok = true;
  const existing = await travelEvents(token, base, mainId);
  for (const kind of ["before", "after"] as const) {
    const m = kind === "before" ? before : after;
    const cur = existing.find((e: any) => e.extendedProperties?.private?.nsTravelKind === kind);
    if (m > 0 && v.start?.dateTime) {
      const body = travelBody(kind, mainId, v.summary, v.start.dateTime, v.end.dateTime, m);
      const r = cur ? await gcal(token, `${base}/events/${encodeURIComponent(cur.id)}`, { method: "PATCH", body: JSON.stringify(body) })
        : await gcal(token, `${base}/events`, { method: "POST", body: JSON.stringify(body) });
      if (!r.ok) ok = false;
    } else if (cur) {
      await gcal(token, `${base}/events/${encodeURIComponent(cur.id)}`, { method: "DELETE" });
    }
  }
  return ok;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (req.method !== "POST") return jsonRes(req, { error: "POST only" }, 405);
  let b: any; try { b = await req.json(); } catch (_) { return jsonRes(req, { error: "不正なリクエストです" }, 400); }
  const action = String(b?.action ?? "");
  const sb = svc();

  // ---- 定期の片付け（service_role専用）----
  if (action === "cleanup") {
    const key = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
    const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const secret = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();   // cronからは既存の x-notify-secret で呼ぶ（pending-reminders と同じ方式）
    const hdr = (req.headers.get("x-notify-secret") ?? "").trim();
    const same = (a: string, b: string) => a.length === b.length && a.length > 0 && [...a].reduce((r, c, i) => r | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
    if (!(same(auth, key) || same(hdr, secret))) return jsonRes(req, { error: "forbidden" }, 403);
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
    if (!r.ok) {
      if (r.status === 403 || r.status === 404) return jsonRes(req, { error: "この人のカレンダーは、まだあなたに共有されていません（相手が「共有」で追加すると見られます）", notShared: true }, 403);
      const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status);
    }
    await audit(sb, caller.id, "peer_view", { target_user: uid });
    return jsonRes(req, { events: (r.body.items ?? []).filter((e: any) => !e.extendedProperties?.private?.nsTravelFor).map((e: any) => ({ id: e.id, summary: e.summary ?? "(予定あり)", description: e.description ?? "", location: e.location ?? "", start: e.start, end: e.end, colorId: e.colorId ?? "" })) });
  }

  const id = calId(link, which);
  if (!id) return jsonRes(req, { error: which === "shift" ? "専用カレンダーがまだありません" : "カレンダーが正しくありません" }, 400);
  const base = `/calendars/${encodeURIComponent(id)}`;

  if (action === "list_events") {
    const tmin = String(b.timeMin ?? ""), tmax = String(b.timeMax ?? "");
    if (!/^\d{4}-\d{2}-\d{2}T/.test(tmin) || !/^\d{4}-\d{2}-\d{2}T/.test(tmax)) return jsonRes(req, { error: "期間が正しくありません" }, 400);
    const q = new URLSearchParams({ timeMin: tmin, timeMax: tmax, singleEvents: "true", orderBy: "startTime", maxResults: "250" });
    const r = await gcal(token, `${base}/events?${q}`);
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    return jsonRes(req, { events: (r.body.items ?? []).map((e: any) => ({ id: e.id, summary: e.summary ?? "(無題)", description: e.description ?? "", location: e.location ?? "", start: e.start, end: e.end, status: e.status, colorId: e.colorId ?? "", mode: e.extendedProperties?.private?.nsMode ?? "", placeId: e.extendedProperties?.private?.nsPlaceId ?? "", travelFor: e.extendedProperties?.private?.nsTravelFor ?? "", travelKind: e.extendedProperties?.private?.nsTravelKind ?? "" })) });
  }
  if (action === "create_event" || action === "update_event") {
    const eb = eventBody(b); if (!eb.ok) return jsonRes(req, { error: eb.msg }, 400);
    const upd = action === "update_event";
    if (upd && !/^[A-Za-z0-9_-]{5,1024}$/.test(String(b.eventId ?? ""))) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    const body = { ...eb.v }; if (!upd && body.colorId === null) delete body.colorId;
    if (!upd && body.extendedProperties.private.nsPlaceId === null) delete body.extendedProperties.private.nsPlaceId;   // 新規では空の項目を送らない（更新のnullは「消す」）
    const r = await gcal(token, upd ? `${base}/events/${encodeURIComponent(b.eventId)}` : `${base}/events`, { method: upd ? "PATCH" : "POST", body: JSON.stringify(body) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    let travelOk = true;
    if (b.travelBefore !== undefined || b.travelAfter !== undefined) {
      travelOk = await syncTravel(token, base, r.body.id, eb.v, eb.v.start?.dateTime ? mins(b.travelBefore) : 0, eb.v.start?.dateTime ? mins(b.travelAfter) : 0);
    }
    await audit(sb, caller.id, upd ? "event_update" : "event_create", { calendar: which });
    return jsonRes(req, { ok: true, id: r.body.id, travelOk });
  }
  if (action === "delete_event") {
    if (!/^[A-Za-z0-9_-]{5,1024}$/.test(String(b.eventId ?? ""))) return jsonRes(req, { error: "予定が正しくありません" }, 400);
    for (const t of await travelEvents(token, base, String(b.eventId))) await gcal(token, `${base}/events/${encodeURIComponent(t.id)}`, { method: "DELETE" }); // 連動する移動の予定も消す
    const r = await gcal(token, `${base}/events/${encodeURIComponent(b.eventId)}`, { method: "DELETE" });
    if (!r.ok && r.status !== 410) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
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
    return jsonRes(req, { rules: (r.body.items ?? []).filter((x: any) => x.scope?.type === "user").map((x: any) => ({ id: x.id, email: x.scope.value, role: x.role })) });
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
    if (!["reader", "writer"].includes(role)) return jsonRes(req, { error: "権限は「見るだけ」か「編集もできる」から選んでください" }, 400);
    if (!emailAllowed(email)) return jsonRes(req, { error: "会社のメールアドレス以外には共有できません" }, 400);
    if (email === String(link.google_email).toLowerCase()) return jsonRes(req, { error: "自分には共有できません" }, 400);
    // 共有先は、有効なポータル利用者のメールだけ
    const target = targetUserId ? { id: targetUserId }
      : (await sb.from("users").select("id").ilike("email", email.replace(/[\\%_]/g, "\\$&")).eq("is_active", true).maybeSingle()).data;
    if (!target) return jsonRes(req, { error: "ポータルの利用者として登録されているメールアドレスだけに共有できます" }, 400);
    const r = await gcal(token, `${base}/acl`, { method: "POST", body: JSON.stringify({ role, scope: { type: "user", value: email } }) });
    if (!r.ok) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    await audit(sb, caller.id, "acl_add", { calendar: which, target_domain: domainOf(email), target_user: target.id, role });
    return jsonRes(req, { ok: true });
  }
  if (action === "acl_remove") {
    const rid = String(b.ruleId ?? "");
    if (!/^user:[^\s/]{3,200}$/.test(rid)) return jsonRes(req, { error: "共有設定が正しくありません" }, 400);
    const r = await gcal(token, `${base}/acl/${encodeURIComponent(rid)}`, { method: "DELETE" });
    if (!r.ok && r.status !== 404 && r.status !== 410) { const e = gErr(r); return jsonRes(req, { error: e.msg }, e.status); }
    await audit(sb, caller.id, "acl_remove", { calendar: which });
    return jsonRes(req, { ok: true });
  }
  return jsonRes(req, { error: "不明な操作です" }, 400);
});
