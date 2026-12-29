// スマレジ・タイムカード 勤怠実績の日次取込 Edge Function
// docs/実装指示書_データ基盤Day2_勤怠API取込.md タスクC
// 2026-08-21 新規作成。
//
// 目的: 「CSV手動ダウンロード→シート貼り付け」を止めずに（旧経路は並走）、
//   スマレジの打刻実績(division=result)をAPIで取得し、attendance_records・
//   labor_cost_daily へ保存する。
//
// 従業員の特定は employee_profiles.smaregi_staff_id をキーにする
//   （「スマレジが従業員情報の正本」という2026-08-21のユーザー方針決定に基づく。
//    public.users.smaregi_staff_id という同名の別列があるが未使用＝混同しないこと）。
//
// スマレジAPIの応答は shiftDaily が「日付 → 店舗ID → 連番」のネストしたオブジェクト
// （配列ではない）。2026-08-21に使い捨てEdge Functionで実データを確認して判明。
//
// 呼び出し方:
//   { action: "sync", date_from?: "YYYY-MM-DD", date_to?: "YYYY-MM-DD" }
//     省略時は「昨日1日分」を対象にする（日次バッチ想定）。
//   認可: CEO/HQ/マスターのユーザーJWT、または内部の合言葉(p_secret)。
//     現状はservice_role権限での呼び出し（launchd/cron等の内部呼び出し）を主眼に、
//     人が確認のため叩く場合は認証済みCEO/HQ/マスターのJWTを必須にする。
import { createClient } from "npm:@supabase/supabase-js@2";
import { isServiceRoleRequest, safeEqual, verifiedUid } from "../_shared/auth-verify.ts";
import { flattenDaily, judge, mergeResults, resultsToRecs, type Rec } from "../_shared/attendance-merge.ts";
import { loadContracts, getContractToken, loadLinks, loadStoreMap, API_BASE } from "../_shared/smaregi-contracts.ts";
import { channelFor } from "../_shared/slack-route.ts";
import { extScope } from "../_shared/ext-scope.ts";

// 2026-11-07: 休憩（breakStartTime1〜breakEndTime2）を labor_cost_daily の break_* 列へ。取込・判定ロジックは無変更（列の追加のみ）。
// 2026-11-07: スマレジ側で直接修正された勤務の検知（ユーザー指示）。前回取込済みの行と出勤・退勤・休憩を比べ、違えば
//   sf_attendance_smaregi_changes に積み、勤怠確認チャンネル（slack_channels 'kintai.check'）へ「✏️ スマレジ側で直接修正」を通知。
//   対象外: 手修正ロック中（manual_fixed_at）・前回は退勤がまだ無かった行・休憩は前回取込で休憩を持っていた行だけ比較（初回の列追加で誤検知しない）。
// 2026-10-17 担当D: 複数契約対応。契約（smaregi_contracts）ごとにループし、従業員×契約リンクのスタッフIDと
// 契約ごとの店舗対応（store_external_mappings）で勤怠を取り込む（契約が違えば同じ番号の事業所IDが別店舗を指すため）。
const SCOPES = "timecard.shifts:read timecard.shifts:write";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// 2026-11-15（セキュリティ修正）: これまでは jwtUid で、Authorization のトークンの「中身（sub）」を読むだけで、署名・期限を確かめていなかった
//   → _shared/auth-verify.ts の verifiedUid（Supabase Auth で検証）に置きかえ。サービス用の鍵の判定も部分一致から完全一致（isServiceRoleRequest）へ。
// 2026-12-03 担当D: 毎時の取り込み（DB の pg_cron → x-notify-secret）が、上の修正を戻した版に差し替わった時期があり、
//   本番（修正済み）では「権限なし」で毎時失敗していた。→ 修正を保ったまま、合言葉の経路（safeEqual で完全一致）を足した。

// {y}-{m} の月ごとにdaily(division=result)を取得。年月をまたぐ範囲指定はこの関数の外でループする
async function fetchMonthResults(token: string, contract: string, staffId: string, year: number, month: number) {
  const url = `${API_BASE}/${contract}/timecard/shifts/staffs/${staffId}/daily?division=result&year=${year}&month=${String(month).padStart(2, "0")}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`smaregi API error (staff ${staffId} ${year}-${month}): ${res.status} ${t}`);
  }
  const body = await res.json();
  // shiftDaily: { "YYYY-MM-DD": { [storeId]: { "0": {...record}, "1": {...同じ店・同じ日の2件目}, personnelExpenses: "..." } } }
  // 2026-12-03: これまで "0" だけ読んでいて、同じ店・同じ日の2件目以降が落ちていた → 全部ひらく（_shared/attendance-merge.ts）
  return flattenDaily(body?.shiftDaily ?? {});
}

// 2026-12-03: 打刻を1件ずつ返す取得口。日別の取得口が一部の日を返さないことがあるため、足りない打刻を補うのに使う（最大3か月・1人×1か月で呼ぶ）
async function fetchStaffResults(token: string, contract: string, staffId: string, from: string, to: string): Promise<Rec[]> {
  const url = `${API_BASE}/${contract}/timecard/shifts/results?from_date=${from}&to_date=${to}&staff_id=${staffId}&limit=2000`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`results API ${res.status}`);
  const j = await res.json().catch(() => null);
  return resultsToRecs(Array.isArray(j) ? j : (j?.results ?? j?.data ?? []));
}

// ---- 2026-11-07 スマレジ側の直接修正の検知 ----
const sameTime = (a: string | null | undefined, b: string | null | undefined) => {
  if (!a && !b) return true; if (!a || !b) return false;
  return new Date(a).getTime() === new Date(b).getTime();
};
function hmJst(iso: string | null | undefined, workDate?: string): string {
  if (!iso) return "なし";
  const d = new Date(iso); const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d)) p[x.type] = x.value;
  const date = `${p.year}-${p.month}-${p.day}`;
  return `${workDate && date > workDate ? "翌" : ""}${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
}
function breakText(s1: any, e1: any, s2: any, e2: any, workDate: string): string {
  const one = (s: any, e: any) => s ? `${hmJst(s, workDate)}−${e ? hmJst(e, workDate) : "終了なし"}` : null;
  const parts = [one(s1, e1), one(s2, e2)].filter(Boolean);
  return parts.length ? parts.join("・") : "なし";
}
// 前回取込済みの行（prev）と今回（r）の差分。違いが無ければ null
function detectChange(prev: any, r: any, workDate: string): { before: any; after: any; text: string } | null {
  if (!prev || prev.manual_fixed_at || !prev.clock_out || !r.leaving) return null;
  const diffs: string[] = [];
  if (!sameTime(prev.clock_in, r.attendance)) diffs.push(`出勤 ${hmJst(prev.clock_in, workDate)} → ${hmJst(r.attendance, workDate)}`);
  if (!sameTime(prev.clock_out, r.leaving)) diffs.push(`退勤 ${hmJst(prev.clock_out, workDate)} → ${hmJst(r.leaving, workDate)}`);
  if (prev.break_minutes != null) { // 休憩は一度取り込んだ行だけ比べる
    if (!sameTime(prev.break_start_1, r.breakStart1) || !sameTime(prev.break_end_1, r.breakEnd1) || !sameTime(prev.break_start_2, r.breakStart2) || !sameTime(prev.break_end_2, r.breakEnd2)) {
      diffs.push(`休憩 ${breakText(prev.break_start_1, prev.break_end_1, prev.break_start_2, prev.break_end_2, workDate)} → ${breakText(r.breakStart1, r.breakEnd1, r.breakStart2, r.breakEnd2, workDate)}`);
    }
  }
  if (!diffs.length) return null;
  return {
    before: { clock_in: prev.clock_in, clock_out: prev.clock_out, break_start_1: prev.break_start_1, break_end_1: prev.break_end_1, break_start_2: prev.break_start_2, break_end_2: prev.break_end_2 },
    after: { clock_in: r.attendance, clock_out: r.leaving, break_start_1: r.breakStart1, break_end_1: r.breakEnd1, break_start_2: r.breakStart2, break_end_2: r.breakEnd2 },
    text: diffs.join("／"),
  };
}
async function notifySlack(body: Record<string, unknown>) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-slack`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key }, body: JSON.stringify(body),
  });
  return await res.json().catch(() => null);
}
const WD = ["日", "月", "火", "水", "木", "金", "土"];
async function notifySmaregiChange(sb: any, ch: { labor_cost_daily_id: string; user_id: string; store_id: string; work_date: string; text: string; before: any; after: any }) {
  const { data: ins } = await sb.from("sf_attendance_smaregi_changes").insert({
    labor_cost_daily_id: ch.labor_cost_daily_id, user_id: ch.user_id, store_id: ch.store_id, work_date: ch.work_date,
    before: ch.before, after: ch.after, diff_text: ch.text,
  }).select("id").single();
  if (!ins?.id) return { ok: false, error: "insert failed" };
  const [{ data: u }, { data: st }] = await Promise.all([sb.from("users").select("name").eq("id", ch.user_id).maybeSingle(), sb.from("stores").select("name").eq("id", ch.store_id).maybeSingle()]);
  const [y, m, d] = ch.work_date.split("-").map(Number);
  const title = `${m}/${d}（${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）　${st?.name ?? ""}`;
  const nid = crypto.randomUUID();
  const r = await notifySlack({
    action: "send", notification_id: nid, channel_key: await channelFor(sb, "kintai.check", ch.store_id), event: "attendance_smaregi_change", source: "ef:smaregi-attendance-sync",
    text: `✏️ スマレジ側で直接修正 ${title} ${u?.name ?? ""} ${ch.text}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `✏️ *スマレジ・タイムカード側で直接修正されました*\n${title}\n*${u?.name ?? ""}*\n${ch.text}\n管理システムには今朝の取込で反映済み。心当たりを確認してください` } },
      { type: "actions", block_id: "attendance_change", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "○ 確認した", emoji: true }, action_id: "attendance.change.ack", value: JSON.stringify({ change_id: ins.id, notification_id: nid }) },
      ] },
      { type: "context", elements: [{ type: "mrkdwn", text: `変更 \`${String(ins.id).slice(0, 8)}\`・勤怠の修正は Slack の「× 修正する」→ マスター承認の流れで行う約束です` }] },
    ],
    dedupe_key: `attendance_change:${ins.id}`, ref: { table: "sf_attendance_smaregi_changes", id: ins.id }, username: "勤怠確認", icon_emoji: ":pencil2:",
  });
  if (r?.ok && r.notification_id) await sb.from("sf_attendance_smaregi_changes").update({ notification_ids: [r.notification_id] }).eq("id", ins.id);
  return { ok: !!r?.ok, change_id: ins.id, error: r?.error };
}

// 休憩合計（分）。開始・終了がそろった休憩だけ数える（2026-11-07）
function breakMinutes(r: any): number | null {
  let total = 0, any = false;
  for (const [s, e] of [[r.breakStart1, r.breakEnd1], [r.breakStart2, r.breakEnd2]]) {
    if (!s || !e) continue;
    const m = (new Date(e).getTime() - new Date(s).getTime()) / 60000;
    if (Number.isFinite(m) && m > 0) { total += m; any = true; }
  }
  return any ? Math.round(total) : (r.breakStart1 || r.breakStart2 ? null : 0);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = svc();
    let body: any = {};
    try { body = await req.json(); } catch { /* GET等ボディなし */ }

    // 認可: CEO/HQ/マスター/店長/チーム長のJWT、またはservice_roleキー直呼び（内部バッチ用）を許可
    // 2026-09-08追加: ユーザー指示「店長・チーム長もスマレジと同期の権限付与してください」に対応
    //   （nippoのシフト管理UI「実績・差異」タブのスマレジ最新取得ボタンを店長・チーム長にも開放）
    // DB（pg_cron）からの毎時呼び出し用。内部の合言葉(x-notify-secret＝NOTIFY_SLACK_SECRET)が一致すれば service_role と同じ扱い
    const nsec = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim(), gsec = (req.headers.get("x-notify-secret") ?? "").trim();
    const secretOk = nsec.length >= 16 && safeEqual(gsec, nsec);
    const isServiceRole = secretOk || isServiceRoleRequest(req);
    let externalCaller = false;
    if (!isServiceRole) {
      const uid = await verifiedUid(req, sb);
      const { data: u } = await sb.from("users").select("role,is_master,is_active").eq("id", uid).maybeSingle();
      if (!u?.is_active || !(u.is_master || ["CEO", "HQ", "TENCHO", "TEAM"].includes(u.role))) {
        return json({ ok: false, error: "権限がありません（CEO/HQ/店長/チーム長/マスターのみ）" }, 403);
      }
      externalCaller = (await extScope(sb, uid)).external;
    }

    // 2026-12-03 調査用（読み取りだけ・サーバー鍵／合言葉の呼び出しのみ）: スマレジの「日別の勤務実績」の生の返事を、指定した日だけ返す。
    //   何も書き込まない。{ probe: { contract_id, staff_id, year, month, dates?: ["YYYY-MM-DD"] } }
    if (body.probe) {
      if (!isServiceRole) return json({ ok: false, error: "権限がありません" }, 403);
      const pr = body.probe;
      const tk = await getContractToken(String(pr.contract_id), SCOPES);
      const url = `${API_BASE}/${pr.contract_id}/timecard/shifts/staffs/${pr.staff_id}/daily${pr.division === "none" ? "?" : `?division=${String(pr.division ?? "result")}&`}year=${Number(pr.year)}&month=${String(Number(pr.month)).padStart(2, "0")}`;
      if (pr.results) { // 打刻を1件ずつ返す取得口（/shifts/results）。from_date〜to_date（最大3か月）
        const ru = `${API_BASE}/${pr.contract_id}/timecard/shifts/results?from_date=${pr.results.from}&to_date=${pr.results.to}&staff_id=${pr.staff_id}&limit=500`;
        const rr = await fetch(ru, { headers: { Authorization: `Bearer ${tk}` } });
        const rb = await rr.json().catch(() => null);
        const list = Array.isArray(rb) ? rb : (rb?.results ?? rb?.data ?? rb);
        const slim = Array.isArray(list) ? list.map((x: any) => ({ id: x.shiftResultId ?? x.id, date: x.shiftDateYm ?? x.date, store: x.storeId, att: x.attendanceAt ?? x.attendance, lv: x.leavingAt ?? x.leaving, calc: x.calculated })) : list;
        return json({ ok: rr.ok, status: rr.status, count: Array.isArray(list) ? list.length : null, results: pr.raw && Array.isArray(list) ? list.filter((x: any) => JSON.stringify(x).includes(String(pr.raw))) : slim });
      }
      const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
      const b = await r.json().catch(() => null);
      const daily = b?.shiftDaily ?? {};
      const want: string[] | null = Array.isArray(pr.dates) && pr.dates.length ? pr.dates.map(String) : null;
      const out: Record<string, unknown> = {};
      for (const [d, v] of Object.entries<any>(daily)) if (!want || want.includes(d)) out[d] = v;
      return json({ ok: r.ok, status: r.status, topKeys: Object.keys(b ?? {}), days: Object.keys(daily).length, shiftDaily: out });
    }

    // 対象期間: デフォルトは「昨日」（日次バッチ想定）
    // 2026-08-24修正: 旧実装には2つのバグが複合していた（D-3実装中に8/22・8/23の欠落で発覚）。
    //   ①new Date()がUTC基準のため、08:00 JST（=前日23:00 UTC）に実行されるcronでは
    //     「JSTの本当の昨日」ではなく2日前を指してしまう
    //   ②日付文字列(body.date_from等)からはnew Date("YYYY-MM-DD")で常に0時0分になるのに対し、
    //     デフォルトの「昨日」はnew Date()由来で時刻成分が残ったままだったため、下のフィルタ
    //     `d < dateFrom`（dは0時0分）が単一日指定時に常にtrueとなり、実際にはinserted:0のまま
    //     何日も自動同期が空振りし続けていた（実行ログの"inserted":0の連続で確認）
    // 対策: JST基準で計算した「昨日」を一度'YYYY-MM-DD'文字列にしてから、body.date_from等と
    //   同じnew Date(文字列)経路に通す（＝常に0時0分になる・時刻成分を持ち込まない）。
    const nowJst = new Date(Date.now() + 9 * 3600 * 1000);
    const yesterdayStr = new Date(nowJst.getTime() - 86400000).toISOString().slice(0, 10);
    const dateFrom = new Date(body.date_from || yesterdayStr);
    const dateTo = new Date(body.date_to || yesterdayStr);

    const monthsSeen = new Set<string>();
    let cur = new Date(dateFrom);
    const months: Array<{ y: number; m: number }> = [];
    while (cur <= dateTo) {
      const key = `${cur.getFullYear()}-${cur.getMonth() + 1}`;
      if (!monthsSeen.has(key)) { monthsSeen.add(key); months.push({ y: cur.getFullYear(), m: cur.getMonth() + 1 }); }
      cur = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
    }

    let inserted = 0, skipped = 0;
    const errors: string[] = [];
    const staffNotFound: string[] = []; // 2026-09-09追加: スマレジ側に存在しないstaff_id（本部・マスター等の疑似アカウントに多い）。毎回失敗するとわかっているためerrorCountには含めない
    // 2026-09-09追加: attendance_records（生ログ）は(user_id,work_date)にunique制約があり「1日1行」設計。
    //   一方labor_cost_dailyはsmaregi_shift_result_id単位で複数行保持できる設計（split shift対応）。
    //   従来はattendance_recordsもsmaregi_shift_result_id単位でupsertしていたため、1日に複数の
    //   シフト結果（ランチ→ディナー等の分割シフト）がある人で(user_id,work_date)の一意制約違反が
    //   多発していた（実行結果で306件反映／エラー43件のうち大半を占めていた）。
    //   対策: (user_id,work_date)ごとに、その日の最も早い出勤〜最も遅い退勤にまとめてから
    //   1日1行でupsertする（onConflictも(user_id,work_date)に変更）
    const attendanceByDay = new Map<string, { user_id: string; store_id: string; work_date: string; clock_in: string | null; clock_out: string | null }>();

    const contracts = await loadContracts(sb, body.contract_id ? String(body.contract_id) : undefined);
    if (!contracts.length) return json({ ok: false, error: "有効なスマレジ契約がありません（smaregi_contracts または環境変数）" }, 500);
    const byContract: any[] = [];
    let contractsFailed = 0;
    let totalStaff = 0;

    // 2026-11-07: 直接修正の検知用に、対象期間の取込済み行を先に読む（smaregi_shift_result_id → 行）

    const existing = new Map<string, any>();
    const byClock = new Map<string, any>();

    {
      // 2026-12-03: 1回の読み込みは最大1000行で切れる（11月分だけで1000行を超える）ため、ページを分けて全部読む。
      //   切れたままだと「取り込み済み」を見落とし、補いの打刻が二重に入ってしまう。
      const ex: any[] = [];
      for (let from = 0; ; from += 1000) {
        const { data: page, error: exErr } = await sb.from("labor_cost_daily")
          .select("id,smaregi_shift_result_id,user_id,store_id,work_date,clock_in,clock_out,break_start_1,break_end_1,break_start_2,break_end_2,break_minutes,manual_fixed_at")
          .gte("work_date", dateFrom.toISOString().slice(0, 10)).lte("work_date", dateTo.toISOString().slice(0, 10))
          .order("id").range(from, from + 999);
        if (exErr) return json({ ok: false, error: `取り込み済みの一覧を読めません: ${exErr.message}` }, 500);
        ex.push(...(page ?? []));
        if (!page || page.length < 1000) break;
      }
      for (const e of ex) if (e.smaregi_shift_result_id) existing.set(e.smaregi_shift_result_id, e);
      // 2026-12-03: 同じ人・同じ店・同じ日・同じ出勤時刻の行（補いの重複を防ぐ／補いの合成IDを本物のIDに付け替えるため）
      for (const e of ex) if (e.clock_in) byClock.set(`${e.user_id}|${e.store_id}|${e.work_date}|${new Date(e.clock_in).getTime()}`, e);
    }
    // 2026-12-12 「この打刻は無視する」目印（出勤取消の承認後も、スマレジの API では消せなかった打刻）。取り込まない。読めなくても今までどおり動く
    const ignoredKeys = new Set<string>();
    try {
      const { data: ig } = await sb.from("sf_attendance_ignored_punches").select("shift_key").limit(5000);
      for (const x of ig ?? []) if (x.shift_key) ignoredKeys.add(String(x.shift_key));
    } catch (_) { /* 目印の表が読めなければ無し扱い */ }

    const smaregiChanges: any[] = [];
    // 2026-12-03: 試し実行（dry_run:true は何も書かない。取り直しの前に「何が増えるか」の一覧を出すため）／取り込まなかった勤務／補った勤務
    const dryRun = body.dry_run === true;
    const rejectedAll: { contract: string; corpId: string | null; name: string; staffId: string; storeIdSmaregi: string; storeId: string | null; rec: Rec; reason: string }[] = [];
    const wouldInsert: { name: string; date: string; storeIdSmaregi: string; from: string; origin: string; att: string | null; lv: string | null }[] = [];
    let supplemented = 0, supplementErrors = 0, supplementFirstError = "";
    const t0 = Date.now();


    for (const c of contracts) {
    const tag = `…${c.contract_id.slice(-3)}`;
    const sum = { contract: tag, label: c.label, staff: 0, inserted: 0, errors: 0 };
    byContract.push(sum);
    let token: string, links: any[], storeMap: Record<string, string>;
    try {
      token = await getContractToken(c.contract_id, SCOPES);
      links = await loadLinks(sb, c.contract_id, dateFrom.toISOString().slice(0, 10), dateTo.toISOString().slice(0, 10));
      storeMap = await loadStoreMap(sb, c, dateTo.toISOString().slice(0, 10)); // 取込対象日で引く（運営変更の前後で店舗の対応が変わるため）
    } catch (e) { errors.push(`契約${tag}: ${String(e)}`); sum.errors++; contractsFailed++; continue; } // 契約単位で失敗を記録し他の契約は続行
    sum.staff = links.length; totalStaff += links.length;
    for (const p of links) {
      for (const { y, m } of months) {
        try {
          // 日別の取得口（同じ店・同じ日の2件目以降も読む）＋ 打刻を1件ずつ返す取得口（日別に出ない日を補う）を同時に取る
          const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
          const mm = String(m).padStart(2, "0");
          const [dailyRecs, extra] = await Promise.all([
            fetchMonthResults(token, c.contract_id, p.smaregi_staff_id, y, m),
            fetchStaffResults(token, c.contract_id, p.smaregi_staff_id, `${y}-${mm}-01`, `${y}-${mm}-${String(lastDay).padStart(2, "0")}`)
              .catch((e) => { supplementErrors++; if (!supplementFirstError) supplementFirstError = `staff ${p.smaregi_staff_id} ${y}-${m}: ${String(e).slice(0, 120)}`; return [] as Rec[]; }),
          ]);
          const inRange = (r: Rec) => { const d = new Date(r.date); return !(d < dateFrom || d > dateTo); }; // 月単位取得なので範囲外は捨てる
          const recs0 = mergeResults(dailyRecs, extra).filter(inRange);
          const keyOf = (r: Rec) => (c.is_default ? r.shiftResultId : `${c.contract_id}:${r.shiftResultId}`);
          const recs = recs0.filter((r) => !ignoredKeys.has(keyOf(r)));   // 2026-12-12 「この打刻は無視する」目印（スマレジで消せない打刻）
          const clockKey = (r: Rec) => `${p.user_id}|${storeMap[r.storeIdSmaregi]}|${r.date}|${r.attendance ? new Date(r.attendance).getTime() : ""}`;
          const isKnown = (r: Rec) => existing.has(keyOf(r)) || byClock.has(clockKey(r));
          // 社長決定（2026-12-03）: 明らかにおかしい勤務（16時間超・退勤が出勤より前）と、同じ日の別の勤務と時間が重なるものは、取り込まないで知らせる
          const { accepted, rejected } = judge(recs, isKnown);
          for (const x of rejected) rejectedAll.push({ contract: tag, corpId: c.corporation_id, name: p.users?.name ?? `staff ${p.smaregi_staff_id}`, staffId: p.smaregi_staff_id, storeIdSmaregi: x.rec.storeIdSmaregi, storeId: storeMap[x.rec.storeIdSmaregi] ?? null, rec: x.rec, reason: x.reason });
          for (const r of accepted) {
            const storeId = storeMap[r.storeIdSmaregi];
            if (!storeId) { errors.push(`store未対応: 契約${tag} smaregi_store_id=${r.storeIdSmaregi}`); sum.errors++; continue; }
            if (!r.shiftResultId) { skipped++; continue; }

            // スマレジのシフト結果IDは契約ごとの採番（別契約で同じ番号がありうる）。既定の契約は従来どおり素のID、それ以外は契約IDを前置して衝突を防ぐ
            const shiftKey = keyOf(r);
            let prev = existing.get(shiftKey);
            const sameClock = byClock.get(clockKey(r));
            if (!prev && sameClock) {
              if (r.origin === "results") continue; // 同じ打刻がすでに取り込まれている
              // 日別の取得口に本物のIDで出てきた打刻: 補いの行（合成ID）なら、本物のIDに付け替える
              if (/(^|:)R\d+_\d{14}$/.test(String(sameClock.smaregi_shift_result_id))) {
                if (!dryRun) await sb.from("labor_cost_daily").update({ smaregi_shift_result_id: shiftKey }).eq("id", sameClock.id);
                existing.delete(sameClock.smaregi_shift_result_id); existing.set(shiftKey, sameClock); prev = sameClock;
              }
            }
            if (!prev && dryRun) wouldInsert.push({ name: p.users?.name ?? `staff ${p.smaregi_staff_id}`, date: r.date, storeIdSmaregi: r.storeIdSmaregi, from: `契約${tag}`, origin: r.origin === "results" ? "補い" : "日別", att: r.attendance, lv: r.leaving });
            if (r.origin === "results" && !prev) supplemented++;

            // attendance_records用に日別でまとめる（実際のupsertはループの外で1日1回だけ行う）
            const dayKey = `${p.user_id}|${r.date}`;
            const cur = attendanceByDay.get(dayKey);
            if (!cur) {
              attendanceByDay.set(dayKey, { user_id: p.user_id, store_id: storeId, work_date: r.date, clock_in: r.attendance, clock_out: r.leaving });
            } else {
              if (r.attendance && (!cur.clock_in || r.attendance < cur.clock_in)) cur.clock_in = r.attendance;
              if (r.leaving && (!cur.clock_out || r.leaving > cur.clock_out)) cur.clock_out = r.leaving;
            }

            const chg = detectChange(prev, r, r.date);
            if (chg) smaregiChanges.push({ labor_cost_daily_id: prev.id, user_id: p.user_id, store_id: storeId, work_date: r.date, ...chg });
            if (dryRun) { inserted++; sum.inserted++; continue; }
            // labor_cost_daily（集計・見積もり。computed_costの自前計算は次フェーズ）
            const { error: lcErr } = await sb.from("labor_cost_daily").upsert({
              user_id: p.user_id,
              store_id: storeId,
              work_date: r.date,
              clock_in: r.attendance,
              clock_out: r.leaving,
              worked_minutes: r.dutyMinute,
              tardy: r.tardy,
              early_leaving: r.earlyLeaving,
              smaregi_estimate_cost: r.personnelExpenses,
              smaregi_shift_result_id: shiftKey,
              smaregi_staff_id: p.smaregi_staff_id,
              source: "smaregi",
              break_start_1: r.breakStart1, break_end_1: r.breakEnd1, break_start_2: r.breakStart2, break_end_2: r.breakEnd2,
              break_minutes: breakMinutes(r),
              updated_at: new Date().toISOString(),
            }, { onConflict: "smaregi_shift_result_id" });
            if (lcErr) { errors.push(`labor_cost_daily upsert失敗 (${r.shiftResultId}): ${lcErr.message}`); continue; }

            inserted++; sum.inserted++;
          }
        } catch (e) {
          // 2026-09-09追加: スマレジ側にそもそも存在しないstaff_id（400 Bad Request「所属事業所が存在しません。ID: xxx」）は、
          //   何度実行しても必ず失敗する既知のパターンのため、errorsとは別集計にして毎回のノイズを減らす。
          // 注: スマレジのエラー文言(日本語)はres.text()の生JSON中で\uXXXXエスケープされたまま渡ってくるため、
          //   日本語文字列そのものでは一致判定できない。"Bad Request"・"ID:"はASCIIのまま含まれるためこちらで判定する
          const msg = String(e);
          if (msg.includes("400") && msg.includes("Bad Request") && msg.includes("ID:")) {
            staffNotFound.push(p.smaregi_staff_id);
          } else {
            errors.push(`staff ${p.smaregi_staff_id} ${y}-${m}: ${msg}`);
          }
        }
      }
    }

    } // for contracts

    // 2026-11-07: スマレジ側の直接修正を通知（同じ行の未確認の通知が既にあれば出さない）
    const changeResults: any[] = [];
    for (const ch of dryRun ? [] : smaregiChanges) {
      try {
        const { data: dup } = await sb.from("sf_attendance_smaregi_changes").select("id").eq("labor_cost_daily_id", ch.labor_cost_daily_id).eq("status", "open").limit(1);
        if (dup?.length) { changeResults.push({ labor_cost_daily_id: ch.labor_cost_daily_id, skipped: "open" }); continue; }
        changeResults.push(await notifySmaregiChange(sb, ch));
      } catch (e) { changeResults.push({ labor_cost_daily_id: ch.labor_cost_daily_id, error: String(e).slice(0, 200) }); }
    }

    // attendance_records（生ログ）は1日1行にまとめてから書き込む
    for (const rec of dryRun ? [] : attendanceByDay.values()) {
      const { error: arErr } = await sb.from("attendance_records").upsert({
        user_id: rec.user_id,
        store_id: rec.store_id,
        work_date: rec.work_date,
        clock_in: rec.clock_in,
        clock_out: rec.clock_out,
        source: "api",
      }, { onConflict: "user_id,work_date" });
      if (arErr) { errors.push(`attendance_records upsert失敗 (${rec.user_id} ${rec.work_date}): ${arErr.message}`); }
    }

    // 社長決定（2026-12-03）: 取り込まなかった勤務は、勤怠確認チャンネルに知らせる（同じ打刻の知らせは1回だけ＝dedupe_key）。試し実行では送らない
    const rejectedAlerts: any[] = [];
    if (!dryRun && rejectedAll.length) {
      const storeIds = [...new Set(rejectedAll.map((x) => x.storeId).filter(Boolean))] as string[];
      const { data: sts } = storeIds.length ? await sb.from("stores").select("id,name").in("id", storeIds) : { data: [] as any[] };
      const stName = new Map((sts ?? []).map((x: any) => [x.id, x.name]));
      let sent = 0;
      for (const x of rejectedAll) {
        if (sent >= 25) break;
        const [y, m, d] = x.rec.date.split("-").map(Number);
        const title = `${m}/${d}（${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）　${(x.storeId && stName.get(x.storeId)) || `スマレジの事業所${x.storeIdSmaregi}`}`;
        const times = `出勤 ${hmJst(x.rec.attendance, x.rec.date)} → 退勤 ${x.rec.leaving ? hmJst(x.rec.leaving, x.rec.date) : "なし"}`;
        const digits = String(x.rec.attendance ?? "").slice(0, 19).replace(/[-:T]/g, "");
        try {
          const r = await notifySlack({
            action: "send", notification_id: crypto.randomUUID(), channel_key: await channelFor(sb, "kintai.check", x.storeId, x.corpId), event: "attendance_import_skipped", source: "ef:smaregi-attendance-sync",
            text: `⚠️ 勤怠を取り込みませんでした ${title} ${x.name} ${x.reason}`,
            blocks: [
              { type: "section", text: { type: "mrkdwn", text: `⚠️ *この勤務は、おかしいので管理システムに取り込んでいません*\n${title}\n*${x.name}*\n${times}\n理由：${x.reason}\nスマレジ・タイムカードで打刻に誤りがないか確認してください。スマレジで直すと、次の取り込みで反映されます。` } },
            ],
            dedupe_key: `attendance_skipped:${x.contract}:${x.staffId}:${digits}`, username: "勤怠確認", icon_emoji: ":warning:",
          });
          rejectedAlerts.push({ ok: !!r?.ok, error: r?.error });
          sent++;
        } catch (e) { rejectedAlerts.push({ ok: false, error: String(e).slice(0, 120) }); }
      }
    }

    if (externalCaller) {
      return json({ ok: contractsFailed < contracts.length, inserted, errorCount: errors.length, errors: [], staffNotFoundCount: 0 });
    }
    return json({
      ok: contractsFailed < contracts.length,
      dry_run: dryRun,
      elapsed_ms: Date.now() - t0,
      supplemented,
      supplementErrors,
      supplementFirstError: supplementFirstError || undefined,
      rejectedCount: rejectedAll.length,
      rejected: rejectedAll.slice(0, 40).map((x) => ({ name: x.name, date: x.rec.date, store: x.storeIdSmaregi, att: x.rec.attendance, lv: x.rec.leaving, reason: x.reason })),
      rejectedAlertsSent: rejectedAlerts.filter((a) => a.ok).length,
      wouldInsertCount: wouldInsert.length,
      wouldInsert: dryRun ? wouldInsert.slice(0, 400) : undefined,
      contracts: byContract,
      dateFrom: dateFrom.toISOString().slice(0, 10),
      dateTo: dateTo.toISOString().slice(0, 10),
      staffCount: totalStaff,
      inserted,
      skipped,
      smaregiChangeCount: smaregiChanges.length,
      smaregiChanges: changeResults.slice(0, 20),
      staffNotFoundCount: staffNotFound.length,
      staffNotFound: [...new Set(staffNotFound)].slice(0, 10),
      errorCount: errors.length,
      errors: errors.slice(0, 20),
    });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
