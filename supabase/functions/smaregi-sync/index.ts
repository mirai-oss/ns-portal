// スマレジ・タイムカード連携＋通知中継 Edge Function (smaregi-sync) v2.6.14
// v2.6.7: 性別 / 社員番号(自動採番) / 管理者メモ(緊急連絡先・自由項目) をスマレジへ送信
// ※ verify_jwt は OFF にすること（invite_staffs を未ログインの入社者が呼ぶため）。
//    各アクション内で JWT / 招待トークンによる認可チェックを行う。
// actions:
//   { action: "test" }                → 事業所/従業員区分一覧（CEO/HQのみ・疎通確認）
//   { action: "sync", user_id }      → employee_profiles を読みスマレジに従業員登録（本人 or CEO/HQ）
//   { action: "terminate", user_id, date, deactivate?, deactivate_only? } → 退職日をスマレジへ反映＋打刻の利用ON/OFF（CEO/HQ。terminateのみservice_roleも可）
//   { action: "notify_chatwork", secret, room, text, token } → Chatworkへメッセージ送信（DBからの中継用）
//   { action: "staffs" }              → スマレジ登録済みスタッフ一覧＋メール有無（CEO/HQのみ）
//   { action: "invite", staff_id, role, store_ids, days, send_email }
//                                     → スマレジスタッフ紐付きの招待を発行し、必要ならResendでメール送信（CEO/HQのみ）
//   { action: "invite_staffs", invite_token }
//                                    → 未連携スタッフの名前一覧（有効な招待トークン必須・未ログイン可）
//   { action: "pull_profiles", user_id? } → 2026-09-05追加。スマレジ側の住所・生年月日・電話番号・
//     郵便番号・性別・入社日をemployee_profilesへ取り込む（プル方向。push_profileの逆）。
//     user_id省略時は連携済み全員が対象（CEO/HQのみ）。既に入力済みの項目は上書きしない
//   { action: "push_profile", user_id } → 2026-09-05追加。nippo側のemployee_profilesの内容を
//     連携済みのスマレジへ反映（プッシュ方向。既に連携済みの人が対象。本人 or CEO/HQ）
import { createClient } from "npm:@supabase/supabase-js@2";
import { loadContracts, getContractToken, loadStoreMap, loadStoreMapPending, ID_BASE, API_BASE, fetchRoles, pickRoleId, putStaffStore, wantedRoleName } from "../_shared/smaregi-contracts.ts";
import { reconcileWages, holdFor, currentAndFuture, wageSupported as wageSupportedShared } from "../_shared/wage-reconcile.ts";
import { planFixedWage, verifyFixedWage, type FixedPlan } from "../_shared/wage-fixed.ts";

// 2026-10-17 担当D: 複数契約対応。契約は引数contract_id（省略時は既定の契約＝トーホー）で指定する。
// sync(入社登録)・terminate(退職)・push_profile・test・staffs が契約ごとに動く。invite/invite_staffs（スマレジ→ポータルの招待）は
// invitationsに契約の列が無いため既定の契約のみ（LiveGateの人は管理システムの入社登録=sync→employee_smaregi_linksで連携する）。
const IS_PROD = Deno.env.get("SMAREGI_ENV") === "prod";
const CID = Deno.env.get("SMAREGI_CLIENT_ID") ?? "";
const SECRET = Deno.env.get("SMAREGI_CLIENT_SECRET") ?? "";
const SCOPES = "timecard.staffs:read timecard.staffs:write timecard.stores:read timecard.settings:read";
const APP_URL = Deno.env.get("APP_URL") ?? "https://mirai-oss.github.io/nippo/";
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "鳥一代グループ 日報システム <onboarding@resend.dev>";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// 2026-11-15（セキュリティ修正）: これまでは、Authorization のトークンの「中身（sub）」を読むだけで、署名・期限を確かめていなかった
//   （この関数は verify_jwt=false で配置している）。→ Supabase Auth にトークンを渡して検証し、検証できたときだけ利用者として扱う。
//   サービス用の鍵・合言葉（x-notify-secret）での呼び出しは、今までどおり各入口で別に判定する（ここでは利用者なしになる）。
async function callerRole(req: Request): Promise<{ uid: string; role: string }> {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt || jwt.split(".").length !== 3) return { uid: "", role: "" };
  let uid = "";
  try {
    const { data: au, error } = await svc().auth.getUser(jwt);
    if (!error && au?.user?.id) uid = String(au.user.id);
  } catch (_) { uid = ""; }
  if (!uid) return { uid: "", role: "" };
  const { data } = await svc().from("users").select("role,is_active").eq("id", uid).single();
  return { uid, role: data && data.is_active ? data.role : "" };
}

// 管理システムで扱う賃金設定: 時給(0)・月給(2)・日給(1。全事業所共通・休日賃金なしだけ＝employee_wage_settings の CHECK と同じ）。営業時間帯別(3)は対象外（2026-11-09 日給を追加）
const wageSupported = (w: { division: number; storeId: string | null; holidayWage: number | null }) =>
  w.division === 0 || w.division === 2 || (w.division === 1 && !w.storeId && (w.holidayWage === null || w.holidayWage === undefined));

// 2026-11-15: 社員の月給の止め（app_settings.employee_change.monthly_wage_sync_hold）。
//   止めているあいだは、月給（division=2）の行の修正・削除・送信を、スマレジへ触る前に断る（DB の見張り monthly_wage_sync_hold_guard と同じ除外: 確認が終わった人・入社手続き中の人）。
//   設定を読めないときは、止めている扱い（安全側）。
const MONTHLY_HOLD_MSG = "社員の月給は、スマレジとの差（固定残業代など）の確認が終わるまで、変更・削除を止めています。本部に確認してください";
// deno-lint-ignore no-explicit-any
async function monthlyWageHold(sb: any, userId: string): Promise<boolean> {
  try {
    const { data, error } = await sb.from("app_settings").select("value").eq("key", "employee_change").maybeSingle();
    if (error) return true;
    // deno-lint-ignore no-explicit-any
    const v = (data?.value ?? {}) as Record<string, any>;
    if (v.monthly_wage_sync_hold !== true) return false;
    if (Array.isArray(v.monthly_wage_sync_hold_exempt) && v.monthly_wage_sync_hold_exempt.includes(userId)) return false;
    const { data: wf, error: wErr } = await sb.from("onboarding_workflows").select("id").eq("user_id", userId).in("status", ["hired_confirmed", "form_sent", "registering"]).limit(1);
    if (wErr) return true;
    return !(wf && wf.length);
  } catch (_e) { return true; }
}

async function getToken(C: string): Promise<string> {
  const res = await fetch(`${ID_BASE}/app/${C}/token`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${CID}:${SECRET}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials&scope=" + encodeURIComponent(SCOPES),
  });
  const j = await res.json();
  if (!res.ok || !j.access_token) throw new Error("token error: " + JSON.stringify(j));
  return j.access_token;
}

const api = (C: string, token: string, path: string, init: RequestInit = {}) =>
  fetch(`${API_BASE}/${C}/timecard${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });

// スタッフ全件（ページング・退職者除外）
async function fetchAllStaffs(C: string, token: string) {
  const clsRaw = await api(C, token, "/employee_classifications").then((r) => r.json());
  const clsArr = Array.isArray(clsRaw) ? clsRaw : (clsRaw?.employeeClassifications ?? []);
  const clsMap: Record<string, string> = {};
  for (const c of clsArr) clsMap[String(c.employeeClassificationId)] = c.employeeClassificationName;
  const staffs: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await api(C, token, `/staffs?limit=100&page=${page}`);
    const raw = await r.json().catch(() => null);
    if (!r.ok) throw new Error("staffs error: " + JSON.stringify(raw));
    const arr = Array.isArray(raw) ? raw : (raw?.staffs ?? []);
    for (const s of arr) {
      if (String(s.termination ?? "0") === "1") continue; // 退職者は除外
      staffs.push({
        staffId: String(s.staffId),
        name: s.staffName ?? "",
        kana: s.staffKana ?? "",
        mail: s.mail ?? "",
        classification: clsMap[String(s.employeeClassificationId)] ?? "",
        // 2026-09-05追加: 個人情報の取り込み(pull_profiles)用。/staffs一覧の時点で既に返ってきている
        // フィールドなので、ページング済みのこの一覧をそのまま使い回す（個別に/staffs/{id}を叩き直さない）
        postCode: s.postCode ?? null,
        address: s.address ?? null,
        phone: s.phone ?? null,
        birthday: s.birthday ?? null,
        gender: s.gender ?? null,
        hireDate: s.hireDate ?? null,
      });
    }
    const pageCount = Array.isArray(raw) ? (arr.length < 100 ? page : page + 1) : (raw?.pageCount ?? page);
    if (page >= Number(pageCount) || arr.length === 0) break;
  }
  return staffs;
}

// 2026-09-02追加: スタッフがスマレジ・タイムカード上でどの事業所（店舗）に所属しているかを取得。
// /staffs のスタッフ一覧レスポンス自体には所属店舗の項目が無いため、クエリパラメータ
// store_id で店舗ごとに絞り込んだ一覧を店舗の数だけ呼び、staffId→所属店舗(複数可)の対応表を作る。
// ユーザー要望「事業所で分かれるようにできない？」（一括招待でどの店舗を選べばいいか分からない）への対応。
// storeList: [{ id: 内部store UUID, smaregiStoreId: スマレジ側のstore_id(文字列) }]
async function fetchStaffStoreMap(C: string, token: string, storeList: { id: string; smaregiStoreId: string }[]) {
  const map: Record<string, string[]> = {}; // staffId -> [内部store UUID, ...]
  for (const st of storeList) {
    if (!st.smaregiStoreId) continue;
    try {
      for (let page = 1; page <= 5; page++) {
        const r = await api(C, token, `/staffs?store_id=${encodeURIComponent(st.smaregiStoreId)}&limit=100&page=${page}`);
        const raw = await r.json().catch(() => null);
        if (!r.ok) break;
        const arr = Array.isArray(raw) ? raw : (raw?.staffs ?? []);
        for (const s of arr) {
          const sid = String(s.staffId);
          (map[sid] = map[sid] ?? []).push(st.id);
        }
        const pageCount = Array.isArray(raw) ? (arr.length < 100 ? page : page + 1) : (raw?.pageCount ?? page);
        if (page >= Number(pageCount) || arr.length === 0) break;
      }
    } catch (_) { /* この店舗だけ取得できなくても他の店舗は続行 */ }
  }
  return map;
}

// v2.6.14: スマレジ側で使用中の社員番号を集める（重複を避けるため。退職者も含める）
async function fetchStaffCodes(C: string, token: string): Promise<Set<string>> {
  const set = new Set<string>();
  try {
    for (let page = 1; page <= 20; page++) {
      const r = await api(C, token, `/staffs?limit=100&page=${page}`);
      const raw = await r.json().catch(() => null);
      if (!r.ok) break;
      const arr = Array.isArray(raw) ? raw : (raw?.staffs ?? []);
      for (const s of arr) if (s.staffCode) set.add(String(s.staffCode).trim());
      const pageCount = Array.isArray(raw) ? (arr.length < 100 ? page : page + 1) : (raw?.pageCount ?? page);
      if (page >= Number(pageCount) || arr.length === 0) break;
    }
  } catch (_) { /* 取得できなければ重複チェックはスキップ */ }
  return set;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));

    // 契約の解決（契約IDは契約マスタに登録済みのものだけ許可。省略時は既定の契約＝トーホー）
    const allContracts = await loadContracts(svc());
    const reqContract = body.contract_id
      ? allContracts.find((x) => x.contract_id === String(body.contract_id))
      : (allContracts.find((x) => x.is_default) ?? allContracts[0]);
    if (!reqContract) return json({ ok: false, error: body.contract_id ? "未登録のスマレジ契約IDです" : "有効なスマレジ契約がありません" }, 400);
    const C = reqContract.contract_id;
    const IS_DEFAULT = reqContract.is_default;

    // ---- 未連携スタッフの名前一覧（未ログイン・有効な招待トークン必須） ----
    if (body.action === "invite_staffs") {
      const t = String(body.invite_token ?? "");
      if (!t) return json({ ok: false, error: "invite_token required" }, 400);
      const sb = svc();
      const { data: inv } = await sb.from("invitations").select("id,used_at,expires_at").eq("token", t).maybeSingle();
      if (!inv || inv.used_at || new Date(inv.expires_at) < new Date()) {
        return json({ ok: false, error: "invalid invite" }, 403);
      }
      const token = await getToken(C);
      const staffs = await fetchAllStaffs(C, token);
      const { data: profs } = await sb.from("employee_profiles").select("smaregi_staff_id").not("smaregi_staff_id", "is", null);
      const linked = new Set((profs ?? []).map((p: any) => String(p.smaregi_staff_id)));
      // 未連携のみ・個人情報は名前とフリガナだけ返す
      const list = staffs.filter((s) => !linked.has(s.staffId)).map((s) => ({ staffId: s.staffId, name: s.name, kana: s.kana }));
      return json({ ok: true, staffs: list });
    }

    // ---- 以下は要ログイン ----
    const caller = await callerRole(req);
    const isAdmin = caller.role === "CEO" || caller.role === "HQ";

    // 2026-11-10 Phase 3: 保存後の照合用に従業員 1 人の設定（メール・交通費・源泉所得税・個別Web給与明細・賃金）を読むだけ。service_role（EF onboarding-notify）か CEO/HQ
    //   個人情報は返さない（氏名・住所・電話・生年月日は落とす。メールは伏せ字）
    if (body.action === "staff_get") {
      // 2026-11-09: 運用スクリプト（scripts/commute_compare.py＝駅すぱあと評価版での 20〜30 人比較）からも呼べるよう x-notify-secret も可（他 EF と同じ合言葉）
      const nsec = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
      const bySecret = !!nsec && (req.headers.get("x-notify-secret") ?? "").trim() === nsec;
      const isService = bySecret || (req.headers.get("Authorization") ?? "").includes(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? " ");
      if (!isAdmin && !isService) return json({ ok: false, error: "forbidden" }, 403);
      const sid = String(body.smaregi_staff_id ?? "");
      if (!/^\d{1,10}$/.test(sid)) return json({ ok: false, error: "smaregi_staff_id が不正です" }, 400);
      const token = await getToken(C);
      const r = await api(C, token, `/staffs/${sid}`);
      const raw = await r.json().catch(() => null);
      if (!r.ok) return json({ ok: false, error: `取得失敗(${r.status})` }, r.status === 404 ? 404 : 502);
      const st = Array.isArray(raw) ? raw[0] : raw;
      const mail = String(st?.mail ?? "");
      return json({ ok: true, contract_id: C, staffId: sid,
        mail_masked: mail ? mail.replace(/^(.).*(@.*)$/, "$1***$2") : null, mail_set: !!mail,
        activeFlag: st?.activeFlag ?? null, terminationFlag: st?.terminationFlag ?? null,
        transportationCostApply: st?.transportationCostApply ?? null, withholdingIncomeTaxes: st?.withholdingIncomeTaxes ?? null,
        personalWebStatementScreenDisplayFlag: st?.personalWebStatementScreenDisplayFlag ?? null,
        // 2026-11-09 Phase 6: 年末調整の照合用（API は読み取りのみ。世帯主名は先頭 1 文字だけ）
        yearEnd: { householdHeaderName: st?.householdHeaderName ? String(st.householdHeaderName).slice(0, 1) + "***" : null, householdHeaderRelationship: st?.householdHeaderRelationship ?? null,
          spouseFlag: st?.spouseFlag ?? null, estimateIncome: st?.estimateIncome ?? null, retirementIncome: st?.retirementIncome ?? null, handicappedDivision: st?.handicappedDivision ?? null,
          widowDivision2: st?.widowDivision2 ?? null, widowDivision: st?.widowDivision ?? null, studentFlag: st?.studentFlag ?? null },
        wageApply: (st?.wageApply ?? []).map((w: any) => ({ id: String(w.wageApplyId), division: Number(w.division), storeId: w.storeId ?? null, effectiveDate: String(w.effectiveDate ?? "").slice(0, 10), wage: Number(w.wage) })),
      });
    }

    // 2026-11-16 固定残業代の読み取り確認（読むだけ・スマレジへは書かない）: 月給の人のスマレジ側の賃金設定（wageApply）にある固定残業代の項目を、そのまま返す。
    //   返すのは項目の有無・適用フラグ・金額・含める 6 つ・適用開始日と、人は user_id の先頭 8 文字だけ（氏名は返さない）。CEO/HQ か、x-notify-secret（DB・運用用）
    if (body.action === "wage_fixed_probe") {
      const nsec = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
      const bySecret = !!nsec && (req.headers.get("x-notify-secret") ?? "").trim() === nsec;
      if (!isAdmin && !bySecret) return json({ ok: false, error: "forbidden" }, 403);
      const sb = svc();
      const { data: ws } = await sb.from("employee_wage_settings").select("user_id").eq("contract_id", C).eq("division", 2);
      const uids = [...new Set((ws ?? []).map((w: any) => w.user_id as string))];
      const { data: lk } = await sb.from("employee_smaregi_links").select("user_id,smaregi_staff_id").eq("contract_id", C).is("effective_to", null).in("user_id", uids.length ? uids : ["00000000-0000-0000-0000-000000000000"]);
      const token = await getToken(C);
      const people: any[] = []; let keys: string[] | null = null;
      for (const l of lk ?? []) {
        const r = await api(C, token, `/staffs/${encodeURIComponent(String(l.smaregi_staff_id))}`);
        const raw = await r.json().catch(() => null);
        if (!r.ok) { people.push({ u: String(l.user_id).slice(0, 8), error: `取得失敗(${r.status})` }); continue; }
        const st = Array.isArray(raw) ? raw[0] : raw;
        const monthly = (st?.wageApply ?? []).filter((w: any) => Number(w.division) === 2);
        if (!keys && monthly[0]) keys = Object.keys(monthly[0]).sort();
        people.push({ u: String(l.user_id).slice(0, 8), monthly: monthly.map((w: any) => ({
          effectiveDate: String(w.effectiveDate ?? "").slice(0, 10), wage: Number(w.wage),
          fixedOvertimeWageFlag: w.fixedOvertimeWageFlag ?? null, fixedOvertimeWage: w.fixedOvertimeWage ?? null,
          flags: [w.fixedWageStatutoryOvertimeFlag, w.fixedWageMidnightFlag, w.fixedWagePrescribedHolidayFlag, w.fixedWageStatutoryHolidayFlag, w.fixedWageMonth45HourOvertimeFlag, w.fixedWageMonth60HourOvertimeFlag].map((x) => x ?? null),
        })) });
      }
      return json({ ok: true, contract_id: C, people_count: people.length, wage_apply_field_names: keys, people });
    }

    // 2026-11-18 固定残業代の書き込みの実測（社長承認）。テスト従業員（スマレジ 381・氏名が「テスト」）の、将来の月（2027-02-01）の月給の行だけを使う。
    //   1 回の呼び出しで 1 手だけ実行し、その行を読み直して、固定残業代の項目だけを返す（管理システムの DB には書かない）。
    //   step: create（rules は body.rules・既定は法定内残業だけ）／put_plain（fixedWage なしで PUT）／put_empty_rules（rules: []）／put_null（fixedWage: null）／put_rules（body.rules で PUT）／read／delete
    if (body.action === "wage_fixed_trial") {
      const nsec = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
      const bySecret = !!nsec && (req.headers.get("x-notify-secret") ?? "").trim() === nsec;
      if (!isAdmin && !bySecret) return json({ ok: false, error: "forbidden" }, 403);
      const sid = "381"; const TRIAL_DATE = "2027-02-01";
      const sb = svc();
      const { data: lk } = await sb.from("employee_smaregi_links").select("user_id").eq("contract_id", C).eq("smaregi_staff_id", sid).is("effective_to", null).maybeSingle();
      const { data: tu } = lk ? await sb.from("users").select("name").eq("id", lk.user_id).maybeSingle() : { data: null };
      if (!tu || !/テスト/.test(String(tu.name))) return json({ ok: false, error: "テスト従業員ではないため実行しません" }, 400);
      const token = await getToken(C);
      const read = async () => {
        const r = await api(C, token, `/staffs/${sid}`); const raw = await r.json().catch(() => null); const st = Array.isArray(raw) ? raw[0] : raw;
        return (st?.wageApply ?? []).filter((w: any) => Number(w.division) === 2 && String(w.effectiveDate ?? "").slice(0, 10) === TRIAL_DATE).map((w: any) => ({
          id: String(w.wageApplyId), wage: Number(w.wage), flag: w.fixedOvertimeWageFlag ?? null, amount: w.fixedOvertimeWage ?? null,
          flags: [w.fixedWageStatutoryOvertimeFlag, w.fixedWageMidnightFlag, w.fixedWagePrescribedHolidayFlag, w.fixedWageStatutoryHolidayFlag, w.fixedWageMonth45HourOvertimeFlag, w.fixedWageMonth60HourOvertimeFlag].map((x: any) => x ?? null) }));
      };
      const step = String(body.step ?? "read"); const wage = Number.isInteger(body.wage) ? body.wage : 200000; const amount = Number.isInteger(body.amount) ? body.amount : 30000;
      const rules = Array.isArray(body.rules) ? body.rules : ["statutoryOvertime"];
      const fw = (r: string[]) => ({ amount, rules: r.map((x) => ({ ruleType: x })) });
      let res: { status: number; text: string } | null = null;
      if (step === "create") {
        const rr = await api(C, token, `/staffs/${sid}/wage_apply`, { method: "POST", body: JSON.stringify({ division: 2, effectiveDate: TRIAL_DATE, wage, fixedWage: fw(rules) }) });
        res = { status: rr.status, text: (await rr.text().catch(() => "")).slice(0, 400) };
      } else if (["put_plain", "put_empty_rules", "put_null", "put_rules"].includes(step)) {
        const applyId = String(body.apply_id ?? ""); const cur = (await read()).find((w: any) => w.id === applyId);
        if (!cur) return json({ ok: false, error: "試験用の行が見つかりません（apply_id を確認）" }, 400);
        const b: Record<string, unknown> = { division: 2, effectiveDate: TRIAL_DATE, wage };
        if (step === "put_empty_rules") b.fixedWage = { amount, rules: [] };
        if (step === "put_null") b.fixedWage = null;
        if (step === "put_rules") b.fixedWage = fw(rules);
        const rr = await api(C, token, `/staffs/${sid}/wage_apply/${encodeURIComponent(applyId)}`, { method: "PUT", body: JSON.stringify(b) });
        res = { status: rr.status, text: (await rr.text().catch(() => "")).slice(0, 400) };
      } else if (step === "delete") {
        const applyId = String(body.apply_id ?? ""); const cur = (await read()).find((w: any) => w.id === applyId);
        if (!cur) return json({ ok: false, error: "試験用の行が見つかりません（apply_id を確認）" }, 400);
        const rr = await api(C, token, `/staffs/${sid}/wage_apply/${encodeURIComponent(applyId)}`, { method: "DELETE" });
        res = { status: rr.status, text: (await rr.text().catch(() => "")).slice(0, 200) };
      }
      return json({ ok: true, step, result: res, trial_rows: await read() });
    }

    if (body.action === "test") {
      if (!isAdmin) return json({ ok: false, error: "forbidden" }, 403);
      const token = await getToken(C);
      const [stores, cls] = await Promise.all([
        api(C, token, "/stores").then((r) => r.json()),
        api(C, token, "/employee_classifications").then((r) => r.json()),
      ]);
      return json({ ok: true, env: IS_PROD ? "prod" : "dev", contract: C, stores, classifications: cls });
    }

    if (body.action === "staffs") {
      if (!isAdmin) return json({ ok: false, error: caller.uid ? "forbidden" : "unauthorized" }, caller.uid ? 403 : 401);
      const token = await getToken(C);
      const [staffs, smStoreMap] = await Promise.all([
        fetchAllStaffs(C, token),
        loadStoreMapPending(svc(), reqContract), // スマレジの事業所ID→店舗UUID（契約ごと）
      ]);
      // 2026-09-02追加: 店舗（事業所）ごとの所属を付与（一括招待画面での絞り込み用）
      const storeMap = await fetchStaffStoreMap(
        C, token,
        Object.entries(smStoreMap).map(([smId, id]) => ({ id, smaregiStoreId: String(smId) })),
      );
      for (const s of staffs) s.storeIds = storeMap[s.staffId] ?? [];
      return json({ ok: true, staffs });
    }

    // ---- 2026-09-05追加: スマレジの個人情報(住所・生年月日・電話番号等)をemployee_profilesへ
    //   取り込む（プル方向。既存のaction:"sync"はnippo→スマレジへの一方向pushのみで、
    //   スマレジ側が既に持っている個人情報をnippo側へ反映する経路が無かった＝ユーザー指摘に対応）。
    //   安全のため「現在空欄の項目だけ埋める」方式（既に入力済みの値は絶対に上書きしない）。
    //   body: { action:"pull_profiles", user_id? }  user_id省略時は連携済み全員（CEO/HQのみ）
    if (body.action === "pull_profiles") {
      // 2026-09-05追加: 日次の自動実行（GitHub Actions・smaregi-payroll-sync.ymlと同じ方式）から
      // service_roleキーで呼べるようにする（このアクションだけの限定的なバイパス）
      const isServiceRole = (req.headers.get("Authorization") ?? "").includes(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? " ");
      if (!isAdmin && !isServiceRole) return json({ ok: false, error: caller.uid ? "forbidden" : "unauthorized" }, caller.uid ? 403 : 401);
      const sb = svc();
      const uid = body.user_id ? String(body.user_id) : null;
      let profQuery = sb.from("employee_profiles").select("user_id,smaregi_staff_id,name_kana,birth_date,phone,postal_code,address,gender,hire_date").not("smaregi_staff_id", "is", null);
      if (uid) profQuery = profQuery.eq("user_id", uid);
      const { data: profs } = await profQuery;
      if (!profs || !profs.length) return json({ ok: true, updated: [], skipped: [], errorCount: 0, errors: [] });

      const token = await getToken(C);
      const staffs = await fetchAllStaffs(C, token);
      const byStaffId: Record<string, any> = {};
      for (const s of staffs) byStaffId[s.staffId] = s;

      const genderFromCode = (g: unknown): string | null => {
        const v = String(g ?? "");
        if (v === "0") return "male";
        if (v === "1") return "female";
        return null; // 未選択・不明なコードは無理に埋めない
      };

      const updated: any[] = [];
      const skipped: any[] = [];
      const errors: string[] = [];
      for (const p of profs) {
        const s = byStaffId[String(p.smaregi_staff_id)];
        if (!s) { skipped.push({ user_id: p.user_id, reason: "スマレジ側で見つかりません（退職済み等）" }); continue; }
        const patch: Record<string, unknown> = {};
        if (!p.name_kana && s.kana) patch.name_kana = s.kana;
        if (!p.birth_date && s.birthday) patch.birth_date = s.birthday;
        if (!p.phone && s.phone) patch.phone = s.phone;
        if (!p.postal_code && s.postCode) patch.postal_code = s.postCode;
        if (!p.address && s.address) patch.address = s.address;
        if (!p.gender && genderFromCode(s.gender)) patch.gender = genderFromCode(s.gender);
        if (!p.hire_date && s.hireDate) patch.hire_date = s.hireDate;
        if (!Object.keys(patch).length) { skipped.push({ user_id: p.user_id, reason: "埋める項目がありません（既に入力済み、またはスマレジ側も未入力）" }); continue; }
        patch.updated_at = new Date().toISOString();
        const { error } = await sb.from("employee_profiles").update(patch).eq("user_id", p.user_id);
        if (error) { errors.push(`${p.user_id}: ${error.message}`); continue; }
        updated.push({ user_id: p.user_id, filled: Object.keys(patch).filter((k) => k !== "updated_at") });
      }
      return json({ ok: true, updated, updatedCount: updated.length, skipped, skippedCount: skipped.length, errorCount: errors.length, errors });
    }

    // ---- スマレジスタッフ紐付き招待の発行（＋Resendメール送信） ----
    if (body.action === "invite") {
      if (!isAdmin) return json({ ok: false, error: "forbidden" }, 403);
      const staffId = String(body.staff_id ?? "");
      const role = String(body.role ?? "");
      if (!staffId) return json({ ok: false, error: "staff_id required" }, 400);
      if (!["AL", "SHAIN", "TENCHO", "TEAM", "HQ", "CEO"].includes(role)) {
        return json({ ok: false, error: "invalid role" }, 400);
      }
      const storeIds = Array.isArray(body.store_ids) ? body.store_ids : [];
      const days = Math.max(1, Number(body.days ?? 7));
      const sb = svc();

      // 既に連携済みでないか確認
      const { data: exists } = await sb.from("employee_profiles").select("user_id").eq("smaregi_staff_id", staffId).maybeSingle();
      if (exists) return json({ ok: false, error: "このスタッフは既にアプリと連携済みです" }, 409);

      // スタッフ詳細（メール・氏名）
      const token = await getToken(C);
      const sRes = await api(C, token, `/staffs/${staffId}`);
      const sRaw = await sRes.json().catch(() => null);
      if (!sRes.ok) return json({ ok: false, error: sRaw ?? `HTTP ${sRes.status}` }, 500);
      const staff = Array.isArray(sRaw) ? sRaw[0] : (sRaw?.staffId ? sRaw : (sRaw?.staffs?.[0] ?? sRaw));
      const sName = staff?.staffName ?? "";
      const sKana = staff?.staffKana ?? "";
      const sMail = String(staff?.mail ?? "").trim();

      // 招待発行
      const tok = Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, "0")).join("");
      const { error: ie } = await sb.from("invitations").insert({
        token: tok, role, store_ids: storeIds,
        note: "スマレジ連携: " + sName,
        created_by: caller.uid,
        expires_at: new Date(Date.now() + days * 86400000).toISOString(),
        smaregi_staff_id: staffId, smaregi_staff_name: sName, smaregi_staff_kana: sKana,
      });
      if (ie) return json({ ok: false, error: ie.message }, 500);
      const url = APP_URL + "?invite=" + tok;

      // メール送信（Resend）
      let emailed = false, emailError: string | null = null;
      if (body.send_email) {
        if (!sMail) emailError = "スマレジにメールアドレスが登録されていません";
        else if (!RESEND_KEY) emailError = "RESEND_API_KEY が未設定です";
        else {
          const html = `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;line-height:1.8">
            <h2 style="color:#2b6cb0">🐔 鳥一代グループ 日報・週報システム</h2>
            <p>${sName} さん</p>
            <p>お疲れさまです。本部です。<br>
            スマレジ・タイムカードに登録されているあなたのアカウントを、日報・週報システムと連携するため、以下のリンクからアカウント登録をお願いします。</p>
            <p style="margin:24px 0"><a href="${url}" style="background:#2b6cb0;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold">アカウント登録をはじめる</a></p>
            <p style="font-size:13px;color:#666">・リンクの有効期限は ${days} 日間です<br>
            ・役職と所属店舗は本部側で設定済みです<br>
            ・登録するとスマレジ・タイムカードと自動で連携されます<br>
            ・このメールに心当たりがない場合は破棄してください</p>
            <p style="font-size:12px;color:#999">リンクが開けない場合はこのURLをブラウザに貼り付けてください:<br>${url}</p>
          </div>`;
          const mres = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: RESEND_FROM, to: [sMail],
              subject: "【鳥一代グループ】日報システム アカウント登録のご案内",
              html,
            }),
          });
          const mj = await mres.json().catch(() => ({}));
          if (mres.ok && mj.id) emailed = true;
          else emailError = "メール送信エラー: " + JSON.stringify(mj).slice(0, 300);
        }
      }
      return json({ ok: true, url, token: tok, mail: sMail, emailed, email_error: emailError });
    }

    // v2.6.10: Chatworkへメッセージ送信（DBから呼ばれる。合言葉で認証）
    // ※ pg_net は application/json しか送れず、Chatwork は form-urlencoded を要求するため中継する
    // 2026-08-21: ハードコードだった合言葉をapp_secrets参照に変更（新旧どちらも許可。R6対応）
    if (body.action === "notify_chatwork") {
      const { data: secretRows } = await svc().from("app_secrets").select("key,value")
        .in("key", ["checklist_intake_secret", "checklist_intake_secret_prev"]);
      const secretVals = (secretRows ?? []).map((r: any) => (r.value ?? "").trim());
      if (!secretVals.includes(String(body.secret ?? "").trim())) {
        return json({ ok: false, error: "forbidden" }, 403);
      }
      const room = String(body.room ?? "").trim();
      const text = String(body.text ?? "");
      const cwToken = String(body.token ?? "").trim();
      if (!room || !text || !cwToken) return json({ ok: false, error: "room/text/token required" }, 400);
      const cwRes = await fetch(`https://api.chatwork.com/v2/rooms/${room}/messages`, {
        method: "POST",
        headers: {
          "x-chatworktoken": cwToken,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        // self_unread=1 で「未読」として投稿する（通知バッジが鳴るようにするため）
        body: new URLSearchParams({ body: text, self_unread: "1" }).toString(),
      });
      const cwBody = await cwRes.text();
      // 結果をログに残す（アプリから確認できるように）
      try {
        const sb2 = svc();
        await sb2.from("lark_log").insert({
          ok: cwRes.ok,
          message: text.slice(0, 300),
          detail: `Chatwork room=${room} / HTTP ${cwRes.status} / ${cwBody.slice(0, 200)}`,
        });
      } catch (_) { /* ログ失敗は無視 */ }
      return json({ ok: cwRes.ok, status: cwRes.status, body: cwBody.slice(0, 300) });
    }

    // v2.6.8: 退職日をスマレジへ反映（打刻も利用OFFにする）
    // 2026-10-03(Sync7・退職申請承認): 在籍判定を「退職日の翌日に自動停止」へ変えたため、任意引数を2つ追加
    //   deactivate      … 既定true(従来動作＝退職日の登録＋打刻OFF)。falseなら退職日だけ送り打刻は止めない（承認時に使う）
    //   deactivate_only … trueなら退職日は送らず打刻OFF(activeFlag:false)だけ行う（退職日の翌日の自動処理が使う）
    //   既存の呼び出し元（従業員編集の退職日カード等）は引数なし＝従来どおり。
    // 認可: CEO/HQのJWTに加え、毎日の自動処理(GitHub Actions)がservice_roleキーで呼べるようにした（attendance-syncと同じ方式）。
    //   ※service_role許可はこのterminateアクションだけ。他のアクションは従来どおりCEO/HQのみ
    if (body.action === "terminate") {
      const isService = (req.headers.get("Authorization") ?? "").includes(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? " ");
      if (!isAdmin && !isService) return json({ ok: false, error: caller.uid ? "forbidden" : "unauthorized" }, caller.uid ? 403 : 401);
      const uid = String(body.user_id ?? "");
      const date = body.date ? String(body.date) : null;
      const deactivate = body.deactivate !== false;
      const deactivateOnly = body.deactivate_only === true;
      if (!uid) return json({ ok: false, error: "user_id required" }, 400);
      const sb = svc();
      // 対象の契約: contract_id指定があればその契約だけ（移籍＝旧契約だけ終了）、省略なら有効なリンクすべて（退職＝全契約を終了）
      // deactivate_only（退職日の翌日の自動の打刻OFF）は、退職日でリンクが閉じた後に呼ばれるため、閉じたリンクも対象にする
      const { data: linkRowsAll } = await sb.from("employee_smaregi_links").select("contract_id,smaregi_staff_id,effective_to").eq("user_id", uid);
      const linkRows = (linkRowsAll ?? []).filter((l: any) => deactivateOnly || !l.effective_to);
      let targets: { contract: string; staffId: string }[] = linkRows.map((l: any) => ({ contract: l.contract_id, staffId: String(l.smaregi_staff_id) }));
      if (!targets.length) { // リンク表が未整備の環境向けの互換（employee_profilesの主契約）
        const { data: prof } = await sb.from("employee_profiles").select("smaregi_staff_id").eq("user_id", uid).single();
        if (prof?.smaregi_staff_id) targets = [{ contract: allContracts.find((x) => x.is_default)?.contract_id ?? C, staffId: String(prof.smaregi_staff_id) }];
      }
      if (body.contract_id) targets = targets.filter((t) => t.contract === C);
      if (!targets.length) return json({ ok: true, skipped: "スマレジ未連携のためスキップ" });

      const results: any[] = [];
      for (const t of targets) {
        const token = await getToken(t.contract);
        if (!deactivateOnly) {
          const res = await api(t.contract, token, `/staffs/${t.staffId}`, {
            method: "PATCH",
            body: JSON.stringify({ terminationDate: date }),
          });
          const j = await res.json().catch(() => ({}));
          if (!res.ok) return json({ ok: false, contract: t.contract.slice(-3), status: res.status, error: j }, 500);
        }

        // 退職日を設定したときは打刻も利用OFF、取り消したときはON（失敗しても退職処理自体は成功扱い）。
        // deactivate=false(承認時)は打刻を触らない。deactivate_only=trueは必ず打刻OFF
        let activeResult = "skip";
        if (deactivateOnly || deactivate) {
          try {
            const ar = await api(t.contract, token, `/staffs/${t.staffId}/active`, {
              method: "PUT",
              body: JSON.stringify({ activeFlag: deactivateOnly ? false : (date ? false : true) }),
            });
            activeResult = ar.ok ? "ok" : `HTTP ${ar.status}`;
          } catch (_) { activeResult = "error"; }
        }
        if (deactivateOnly && activeResult !== "ok") return json({ ok: false, staffId: t.staffId, active: activeResult, error: "打刻OFFに失敗しました" }, 500);
        // リンクの期間を更新（退職日を入れたら有効期間をその日で閉じる。取り消し=null指定なら再び有効に）
        if (!deactivateOnly && linkRows.length) {
          if (date) await sb.from("employee_smaregi_links").update({ effective_to: date }).eq("user_id", uid).eq("contract_id", t.contract).is("effective_to", null);
        }
        results.push({ contract: t.contract.slice(-3), staffId: t.staffId, active: activeResult });
      }
      return json({ ok: true, staffId: results[0]?.staffId, terminationDate: deactivateOnly ? undefined : date, active: results[0]?.active, contracts: results });
    }

    // 2026-09-05追加: nippo側で住所・生年月日・電話番号等を編集したら、既に連携済みの
    // スマレジ側にもその場で反映する（nippo→スマレジのpush。pull_profilesの逆方向）。
    // ユーザー要望「どちらかを修正したら同期されるようにしたい」への対応（の半分）。
    // 既に連携済みの人が対象（未連携なら"sync"で新規登録する側の役目のため何もしない）
    if (body.action === "push_profile") {
      const uid = String(body.user_id ?? "");
      if (!uid) return json({ ok: false, error: "user_id required" }, 400);
      if (!caller.uid || (caller.uid !== uid && !isAdmin)) return json({ ok: false, error: "forbidden" }, 403);
      const sb = svc();
      const { data: prof } = await sb.from("employee_profiles").select("*").eq("user_id", uid).maybeSingle();
      // 反映先: 有効な契約リンクすべて（兼務の人は両方の契約のスマレジへ）。リンク表が未整備なら主契約のみ
      const { data: pLinks } = await sb.from("employee_smaregi_links").select("contract_id,smaregi_staff_id").eq("user_id", uid).is("effective_to", null);
      let pushTargets: { contract: string; staffId: string }[] = (pLinks ?? []).map((l: any) => ({ contract: l.contract_id, staffId: String(l.smaregi_staff_id) }));
      if (!pushTargets.length && prof?.smaregi_staff_id) pushTargets = [{ contract: allContracts.find((x) => x.is_default)?.contract_id ?? C, staffId: String(prof.smaregi_staff_id) }];
      if (body.contract_id) pushTargets = pushTargets.filter((t) => t.contract === C);
      if (!prof || !pushTargets.length) return json({ ok: true, skipped: "スマレジ未連携のためスキップ" });

      const patch: Record<string, unknown> = {};
      if (prof.name_kana) patch.staffKana = String(prof.name_kana).slice(0, 50);
      if (prof.birth_date) patch.birthday = prof.birth_date;
      if (prof.phone) patch.phone = String(prof.phone).replace(/[^0-9+-]/g, "").slice(0, 15);
      if (prof.postal_code) patch.postCode = String(prof.postal_code).slice(0, 10);
      if (prof.address) patch.address = String(prof.address).slice(0, 200);
      if (prof.hire_date) patch.hireDate = prof.hire_date;
      const genderMap: Record<string, string> = { male: "0", female: "1", none: "9" };
      if (prof.gender && genderMap[prof.gender]) patch.gender = genderMap[prof.gender];
      if (!Object.keys(patch).length) return json({ ok: true, skipped: "反映する項目がありません" });

      const pushed: any[] = [];
      for (const t of pushTargets) {
        const token = await getToken(t.contract);
        // 入社日は契約ごとに違う（新契約の入社日は契約変更の開始日）ため、既定の契約以外へは送らない
        const body2: Record<string, unknown> = { ...patch };
        if (!allContracts.find((x) => x.contract_id === t.contract)?.is_default) delete body2.hireDate;
        if (!Object.keys(body2).length) { pushed.push({ contract: t.contract.slice(-3), staffId: t.staffId }); continue; }
        const res = await api(t.contract, token, `/staffs/${t.staffId}`, { method: "PATCH", body: JSON.stringify(body2) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) return json({ ok: false, contract: t.contract.slice(-3), status: res.status, error: j }, 500);
        pushed.push({ contract: t.contract.slice(-3), staffId: t.staffId });
      }
      return json({ ok: true, staffId: pushed[0].staffId, pushed: Object.keys(patch), contracts: pushed });
    }

    if (body.action === "sync") {
      const uid = body.user_id;
      if (!uid) return json({ ok: false, error: "user_id required" }, 400);
      // 本人 or CEO/HQ のみ
      if (!caller.uid || (caller.uid !== uid && !isAdmin)) {
        return json({ ok: false, error: "forbidden" }, 403);
      }
      const sb = svc();
      const { data: prof } = await sb.from("employee_profiles").select("*").eq("user_id", uid).single();
      const { data: user } = await sb.from("users").select("name, role").eq("id", uid).single();
      if (!prof || !user) return json({ ok: false, error: "profile not found" }, 404);
      // 既に連携済みなら二重登録しない（v2.6.14まではここで終わっていたが、2026-09-05追記:
      // 個人情報の更新は上のaction:"push_profile"が担当するようになったため、ここでの役割は
      // 「初回のスマレジ新規登録」のみに変更なし）
      // 2026-10-17: 契約ごとに判定。既定の契約は従来どおりemployee_profiles、それ以外の契約はemployee_smaregi_linksの有効行
      if (IS_DEFAULT) {
        if (prof.smaregi_sync_status === "synced" && prof.smaregi_staff_id) {
          return json({ ok: true, staffId: prof.smaregi_staff_id, already: true, contract_id: C });
        }
      } else {
        const { data: existLink } = await sb.from("employee_smaregi_links").select("smaregi_staff_id").eq("user_id", uid).eq("contract_id", C).is("effective_to", null).maybeSingle();
        if (existLink) return json({ ok: true, staffId: existLink.smaregi_staff_id, already: true, contract_id: C });
      }

      const token = await getToken(C);
      // 役職 → スマレジ従業員区分（名前一致、なければ先頭）
      const cls = await api(C, token, "/employee_classifications").then((r) => r.json());
      const roleMap: Record<string, string> = {
        AL: "アルバイト", SHAIN: "正社員", TENCHO: "正社員", TEAM: "管理職", HQ: "管理職", CEO: "管理職",
      };
      const want = roleMap[user.role] ?? "";
      const pick = Array.isArray(cls) && cls.length
        ? (cls.find((c: any) => c.employeeClassificationName === want) ?? cls[0])
        : null;
      if (!pick) {
        if (IS_DEFAULT) await sb.from("employee_profiles").update({ smaregi_sync_status: "error", smaregi_error: "従業員区分が取得できません" }).eq("user_id", uid);
        return json({ ok: false, error: "no employee classification" }, 500);
      }

      const payload: Record<string, unknown> = {
        staffName: String(user.name).slice(0, 50),
        staffKana: String(prof.name_kana || "ミトウロク").slice(0, 50),
        employeeClassificationId: String(pick.employeeClassificationId),
      };
      if (prof.birth_date) payload.birthday = prof.birth_date;
      if (prof.phone) payload.phone = String(prof.phone).replace(/[^0-9+-]/g, "").slice(0, 15);
      if (prof.postal_code) payload.postCode = String(prof.postal_code).slice(0, 10);
      if (prof.address) payload.address = String(prof.address).slice(0, 200);
      if (prof.hire_date) payload.hireDate = prof.hire_date;
      // 他契約（既定以外）への入社登録は、契約変更（移籍・兼務追加）の開始日を入社日にする（例: LiveGateは2026-11-01）。
      // プロフィールの入社日はトーホー入社時のものなので、そのまま送ると新契約の入社日が過去になるため
      if (!IS_DEFAULT) {
        const { data: chg } = await sb.from("hr_change_requests").select("effective_date").eq("user_id", uid).eq("to_contract_id", C)
          .eq("status", "approved").neq("sync_status", "synced").order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (chg?.effective_date) payload.hireDate = String(chg.effective_date).slice(0, 10);
      }

      // v2.6.7-1: 性別（未入力ならスマレジ側の既定「未選択」）
      const genderMap: Record<string, string> = { male: "0", female: "1", none: "9" };
      if (prof.gender && genderMap[prof.gender]) payload.gender = genderMap[prof.gender];

      // v2.6.7-3 / v2.6.14: 社員番号（スマレジ側と重複しない番号を選ぶ）
      let staffCode: string | null = prof.staff_code ?? null;
      if (!staffCode) {
        const { data: sc } = await sb.rpc("next_staff_code");
        if (sc) staffCode = String(sc);
      }
      if (staffCode) {
        const used = await fetchStaffCodes(C, token);
        let guard = 0;
        while (used.has(staffCode) && guard++ < 500) {
          const m = staffCode.match(/^(\d{4})-(\d+)$/);
          staffCode = m ? `${m[1]}-${String(Number(m[2]) + 1).padStart(4, "0")}` : `${staffCode}-2`;
        }
        await sb.from("employee_profiles").update({ staff_code: staffCode }).eq("user_id", uid);
        payload.staffCode = String(staffCode).slice(0, 255);
      }

      // v2.6.7-2: 緊急連絡先・自由項目（銀行情報など）を管理者メモへ
      const memoLines: string[] = [];
      const emg = [prof.emergency_name, prof.emergency_relation ? `（${prof.emergency_relation}）` : "", prof.emergency_phone]
        .filter(Boolean).join(" ").trim();
      if (emg) memoLines.push("【緊急連絡先】" + emg);
      const extra = prof.extra && typeof prof.extra === "object" ? prof.extra : null;
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          if (v == null || v === "") continue;
          const val = Array.isArray(v) ? `${v.length}件の添付（アプリで確認）` : String(v);
          memoLines.push(`【${String(k).slice(0, 40)}】${val.slice(0, 200)}`);
        }
      }
      memoLines.push("※ 日報システムから自動登録（" + new Date().toLocaleDateString("ja-JP") + "）");
      const adminMemo = memoLines.join("\n").slice(0, 1000);
      if (adminMemo) payload.adminMemo = adminMemo;

      let res = await api(C, token, "/staffs", { method: "POST", body: JSON.stringify(payload) });
      let j = await res.json().catch(() => ({}));
      // v2.6.14: 社員番号の重複で弾かれたら、社員番号を外して登録し直す（登録自体を優先）
      if (res.status === 400 && String(j?.detail ?? "").includes("社員番号") && payload.staffCode) {
        delete payload.staffCode;
        await sb.from("employee_profiles").update({ staff_code: null }).eq("user_id", uid);
        res = await api(C, token, "/staffs", { method: "POST", body: JSON.stringify(payload) });
        j = await res.json().catch(() => ({}));
      }
      if (res.status === 201 && j.staffId) {
        if (IS_DEFAULT) {
          // 既定の契約: 従来どおり主契約の写し(employee_profiles)へ。トリガーがトーホー契約のリンクにも反映する
          await sb.from("employee_profiles").update({ smaregi_sync_status: "synced", smaregi_staff_id: String(j.staffId), smaregi_error: null }).eq("user_id", uid);
        } else {
          // それ以外の契約（LiveGate等）: employee_profilesの主契約は変えず、従業員×契約リンクへ保存（兼務なら有効行が2本並ぶ）
          const { error: lerr } = await sb.from("employee_smaregi_links").insert({ user_id: uid, contract_id: C, smaregi_staff_id: String(j.staffId), is_primary: false });
          if (lerr) return json({ ok: false, staffId: j.staffId, contract_id: C, error: "スマレジには登録しましたが、リンクの保存に失敗しました: " + lerr.message }, 500);
        }
        return json({ ok: true, staffId: j.staffId, contract_id: C });
      }
      if (IS_DEFAULT) await sb.from("employee_profiles").update({ smaregi_sync_status: "error", smaregi_error: (JSON.stringify(j) || `HTTP ${res.status}`).slice(0, 500) }).eq("user_id", uid);
      return json({ ok: false, status: res.status, contract_id: C, error: j }, 500);
    }

    // ---- 2026-10-17 担当B: 所属店舗（管理システム）とスマレジの所属事業所を、1人×1契約で今すぐ一致させる（従業員編集の「今すぐ同期」）----
    //   { action:"store_sync", user_id, contract_id?, direction:"portal_to_smaregi"|"smaregi_to_portal", dry_run? }
    //   direction=portal_to_smaregi: 管理システムの所属を正にして、スマレジへ PUT/DELETE /staffs/{id}/staff_stores/{store_id}（既定。設計メモ§11-5＝基本は管理システムが正本）
    //   direction=smaregi_to_portal: スマレジの所属を正にして、管理システムの user_stores をこの契約の店舗の範囲で置き換える
    //   dry_run=true: 何も変えず、スマレジの最新の所属（事業所ごとの所属スタッフ一覧を店舗数ぶん呼んで判定）と差分だけ返す
    //   比べる範囲は「この契約に対応のある店舗」だけ（兼務の人のトーホー側・LiveGate側を混ぜない）。除外リスト(smaregi_store_ignore)の事業所は無視。
    //   安全弁: 正にする側の所属が0件のときは、反対側を全部消してしまうため実行しない。
    //   結果は同期台帳 staff_store_sync（この人×契約の行を作り直す）と スナップショット(smaregi_staff_stores_snapshot)のこの人の行に反映する。
    //   ※スマレジの staff_stores 書き込みAPIは本番で未検証（初回は立会いで dry_run→実行）。認可: CEO/HQ
    if (body.action === "store_sync") {
      // 2026-12-01 社長指示: 入社のときは自動で所属を登録する。サーバー（EF onboarding-notify）からは「足すだけ（add_only）・管理システム→スマレジ」に限って呼べる
      const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      const isServiceAdd = body.add_only === true && String(body.direction ?? "portal_to_smaregi") === "portal_to_smaregi" && !!bearer && bearer === Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!isAdmin && !isServiceAdd) return json({ ok: false, error: "forbidden" }, 403);
      const addOnly = body.add_only === true;
      const uid = String(body.user_id ?? "");
      if (!uid) return json({ ok: false, error: "user_id required" }, 400);
      const direction = String(body.direction ?? "portal_to_smaregi");
      if (!["portal_to_smaregi", "smaregi_to_portal"].includes(direction)) return json({ ok: false, error: "direction が不正です" }, 400);
      const dry = body.dry_run === true;
      const sb = svc();
      // スタッフID（その契約の有効なリンク。既定の契約はリンク表が無い環境のためemployee_profilesへ互換フォールバック）
      let staffId = "";
      const { data: lk } = await sb.from("employee_smaregi_links").select("smaregi_staff_id").eq("user_id", uid).eq("contract_id", C).is("effective_to", null).maybeSingle();
      if (lk?.smaregi_staff_id) staffId = String(lk.smaregi_staff_id);
      else if (IS_DEFAULT) {
        const { data: pr } = await sb.from("employee_profiles").select("smaregi_staff_id").eq("user_id", uid).maybeSingle();
        if (pr?.smaregi_staff_id) staffId = String(pr.smaregi_staff_id);
      }
      if (!staffId) return json({ ok: false, error: "この契約のスマレジにまだ登録されていません" }, 400);

      const storeMap = await loadStoreMapPending(sb, reqContract); // スマレジの事業所ID → 店舗UUID（この契約のもの。今日が空なら予約済みの対応）
      const portalForContract = new Set(Object.values(storeMap));
      const reverse: Record<string, string> = {};            // 店舗UUID → スマレジの事業所ID
      for (const [smId, stId] of Object.entries(storeMap)) if (!reverse[stId]) reverse[stId] = smId;
      const { data: ign } = await sb.from("smaregi_store_ignore").select("store_id").eq("contract_id", C);
      const ignored = new Set((ign ?? []).map((r: any) => String(r.store_id)));

      const token = await getToken(C);
      // スマレジ側の所属（最新）: この人の所属を直接読む。
      //   ※ /staffs?store_id= は所属者が0人の事業所だと全員を返すことがあり、「既に所属している」と誤判定して書き込みが行われなかったため使わない
      const smaregiNow = new Set<string>();            // スマレジの事業所ID（除外を除く）
      const ssRes = await api(C, token, `/staff_stores?staff_id=${encodeURIComponent(staffId)}`);
      const ssRaw = await ssRes.json().catch(() => null);
      if (!ssRes.ok) return json({ ok: false, error: "スマレジの所属を取得できません(" + ssRes.status + "): " + JSON.stringify(ssRaw).slice(0, 160) }, 500);
      for (const x of (Array.isArray(ssRaw) ? ssRaw : (ssRaw?.staffStores ?? []))) {
        const sid = String(x.storeId);
        if (String(x.staffId) === staffId && !ignored.has(sid)) smaregiNow.add(sid);
      }
      const smaregiStoreIds = new Set<string>();       // 店舗UUIDに変換できたもの
      const unmapped: string[] = [];
      for (const sid of smaregiNow) { if (storeMap[sid]) smaregiStoreIds.add(storeMap[sid]); else unmapped.push(sid); }
      const { data: us } = await sb.from("user_stores").select("store_id").eq("user_id", uid);
      const portalIds = new Set<string>((us ?? []).map((r: any) => r.store_id).filter((x: string) => portalForContract.has(x)));
      const onlyPortal = [...portalIds].filter((x) => !smaregiStoreIds.has(x));
      const onlySmaregi = [...smaregiStoreIds].filter((x) => !portalIds.has(x));
      const allIds = [...new Set([...onlyPortal, ...onlySmaregi])];
      const names: Record<string, string> = {};
      if (allIds.length) { const { data: nm } = await sb.from("stores").select("id,name").in("id", allIds); (nm ?? []).forEach((r: any) => { names[r.id] = r.name; }); }
      const label = (ids: string[]) => ids.map((i) => names[i] ?? i);
      const diff = { only_portal: label(onlyPortal), only_smaregi: label(onlySmaregi), unmapped_smaregi_stores: unmapped, in_sync: !onlyPortal.length && !onlySmaregi.length };
      if (dry) return json({ ok: true, dry_run: true, contract_id: C, staffId, ...diff });
      if (diff.in_sync) { /* 既に一致。台帳だけ最新にする */ }

      let addedToSmaregi = 0, removedFromSmaregi = 0, addedToPortal = 0, removedFromPortal = 0;
      if (direction === "portal_to_smaregi") {
        if (!portalIds.size && smaregiStoreIds.size) return json({ ok: false, error: "管理システム側のこの契約の所属が0件のため実行しません（スマレジの所属を全部消してしまうため）。反対向き（スマレジに合わせる）を選ぶか、所属を登録してください" }, 400);
        // 追加には役割ID(roleId)が必須。区分に合う役割（AL=アルバイト／それ以外=社員）を、追加先の事業所ごとに引く
        const { data: urole } = await sb.from("users").select("role").eq("id", uid).maybeSingle();
        const roles = onlyPortal.length ? await fetchRoles(C, token, onlyPortal.map((st) => reverse[st])) : [];
        for (const st of onlyPortal) {
          const smId = reverse[st];
          const roleId = pickRoleId(roles, smId, wantedRoleName(urole?.role));
          if (!roleId) return json({ ok: false, error: `スマレジの事業所${smId}に役割「${wantedRoleName(urole?.role)}」が見つかりません`, added: addedToSmaregi, removed: removedFromSmaregi }, 500);
          const r = await putStaffStore(C, token, staffId, smId, roleId);
          if (!r.ok) return json({ ok: false, error: `スマレジへの所属追加に失敗(${r.status}): ${r.text}`, added: addedToSmaregi, removed: removedFromSmaregi }, 500);
          addedToSmaregi++;
        }
        for (const st of addOnly ? [] : onlySmaregi) {   // add_only: スマレジにだけある所属は外さない
          const smId = reverse[st];
          const r = await api(C, token, `/staffs/${staffId}/staff_stores/${encodeURIComponent(smId)}`, { method: "DELETE" });
          if (!r.ok) return json({ ok: false, error: `スマレジからの所属解除に失敗(${r.status}): ${(await r.text()).slice(0, 200)}`, added: addedToSmaregi, removed: removedFromSmaregi }, 500);
          removedFromSmaregi++;
        }
      } else {
        if (!smaregiStoreIds.size && portalIds.size) return json({ ok: false, error: "スマレジ側のこの契約の所属が0件のため実行しません（管理システムの所属を全部消してしまうため）" }, 400);
        for (const st of onlySmaregi) {
          const { error } = await sb.from("user_stores").insert({ user_id: uid, store_id: st });
          if (error) return json({ ok: false, error: "管理システムへの所属追加に失敗: " + error.message }, 500);
          addedToPortal++;
        }
        for (const st of onlyPortal) {
          const { error } = await sb.from("user_stores").delete().eq("user_id", uid).eq("store_id", st);
          if (error) return json({ ok: false, error: "管理システムの所属解除に失敗: " + error.message }, 500);
          removedFromPortal++;
        }
      }
      // 台帳・スナップショットを「一致した状態」に更新（この人×契約）
      const finalIds = direction === "portal_to_smaregi" ? [...portalIds] : [...smaregiStoreIds];
      const now = new Date().toISOString();
      await sb.from("staff_store_sync").delete().eq("user_id", uid).eq("contract_id", C);
      if (finalIds.length) {
        await sb.from("staff_store_sync").insert(finalIds.map((st) => ({ user_id: uid, contract_id: C, store_id: st, smaregi_staff_id: staffId, smaregi_store_id: reverse[st] ?? null, last_synced_at: now, synced_hash: null })));
      }
      // 所属のズレ一覧(未読バッジ用)から、この人×契約の行を消す（次の日次実行を待たずにバッジを減らす）
      await sb.from("staff_store_mismatch").delete().eq("user_id", uid).eq("contract_id", C);
      await sb.from("smaregi_staff_stores_snapshot").delete().eq("contract_id", C).eq("smaregi_staff_id", staffId);
      const snapIds = finalIds.map((st) => reverse[st]).filter(Boolean);
      if (snapIds.length) await sb.from("smaregi_staff_stores_snapshot").insert(snapIds.map((sm) => ({ contract_id: C, smaregi_staff_id: staffId, smaregi_store_id: sm, fetched_at: now })));
      return json({ ok: true, contract_id: C, staffId, direction, added_to_smaregi: addedToSmaregi, removed_from_smaregi: removedFromSmaregi, added_to_portal: addedToPortal, removed_from_portal: removedFromPortal, ...diff });
    }

    // ---- 2026-10-17 担当B: 賃金設定（時給・月給）の反映／取り込み。管理システム employee_wage_settings が正本 → スマレジ wage_apply ----
    //   { action:"wage_push", user_id, contract_id? }  反映待ち(pending)・失敗(error)の行をスマレジへ。時給=division 0（店舗なし=事業所未指定／店舗あり=事業所別settings）・日給=division 1（2026-11-09 追加・全事業所共通）・月給=division 2。
    //     既にスマレジの賃金設定ID(smaregi_wage_apply_id)がある行は PUT で更新、無ければ POST。POSTが400（同じ適用開始日の重複など）なら、
    //     スマレジ側の既存設定（GET /staffs/{id} の wageApply）から同じ 区分×事業所×適用開始日 を探して PUT する。1行ずつ結果を表へ保存（失敗しても他の行は続行）
    //   { action:"wage_pull", user_id, contract_id?, import? }  スマレジの現在の賃金設定(wageApply)を返す。import=true なら、管理システムに無い行を synced として取り込む
    //     （管理システム側に反映待ちの行がある 区分×事業所×適用開始日 は上書きしない＝ズレとして返す）。日給(1)・営業時間帯別(3)は対象外（件数だけ返す）
    //   { action:"wage_update", user_id, contract_id, id, wage?, holiday_wage?, effective_date? }  既存の賃金設定の金額・休日賃金・適用開始日を直して、スマレジへも反映（区分・店舗は変えない＝変えるときは削除して入れ直す）
    //   { action:"wage_delete", user_id, contract_id, id }  スマレジの賃金設定を削除(DELETE /staffs/{id}/wage_apply/{wage_apply_id}。404は削除済み扱い)してから管理システムの行を消す
    //   ※スマレジの賃金設定API（POST/PUT/DELETE /staffs/{id}/wage_apply）。POST/PUT は本番で確認済み(2026-10-17)。認可: CEO/HQ
    // ---- 2026-10-23 担当B: スマレジの賃金設定を、契約内の在職者全員ぶん管理システムへ取り込む（スマレジ→管理システム） ----
    //   { action:"wage_pull_all", contract_id?, offset?, limit?(既定15・最大30) }  1回の呼び出しで limit 人ずつ処理。画面が done=true になるまで offset=next_offset で繰り返し呼ぶ。
    //   対象=その契約の有効なリンクがあり、管理システムのアカウントが有効な人。取り込むのは「現在有効（適用開始日が今日以前で最新）＋これから適用（未来日）」の
    //   時給(0)・月給(2)だけ（過去の履歴・日給(1)・営業時間帯別(3)・固定残業代は対象外＝件数だけ返す）。
    //   【正本は管理システム（ユーザー確定 2026-10-23）】取り込みは「管理システムに無い行を synced として追加」するだけ（初期投入）。管理システムにある行は上書きしない:
    //   値がスマレジと違うものは drift（ズレ）として返す（直すのは画面の「管理システムに合わせる」＝wage_update でスマレジを管理システムの値に直す）。
    //   スマレジに書き込みはしない（読み取りのみ）。認可: CEO/HQ。応答には氏名を含めない（人数・件数のみ）
    // ---- 2026-11-13: スマレジ・タイムカードの「休憩時間自動設定」を読む（読むだけ。事業所ごと・従業員区分ごと）。社員の休憩の自動補完と二重にならないことの確認用 ----
    //   { action:"timecard_auto_break_settings", contract_id? }  認可: CEO/HQ。スマレジには何も書かない
    if (body.action === "timecard_auto_break_settings") {
      if (!isAdmin) return json({ ok: false, error: "forbidden" }, 403);
      const pick = (x: any) => ({ division: x?.autoBreakTimeDivision ?? null,
        time: [[x?.autoBreakStartTime1 ?? null, x?.autoBreakEndTime1 ?? null], [x?.autoBreakStartTime2 ?? null, x?.autoBreakEndTime2 ?? null]],
        conditions: [1, 2, 3].map((i) => ({ division: x?.[`autoBreakCondition${i}Division`] ?? null, min_work_minutes: x?.[`autoBreakCondition${i}ConditionTime`] ?? null, break_minutes: x?.[`autoBreakCondition${i}SettingTime`] ?? null })) });
      const isOn = (x: any) => { const d = String(x?.autoBreakTimeDivision ?? ""); const t = !!(x?.autoBreakStartTime1 || x?.autoBreakEndTime1 || x?.autoBreakStartTime2 || x?.autoBreakEndTime2);
        const c = [1, 2, 3].some((i) => Number(x?.[`autoBreakCondition${i}SettingTime`] ?? 0) > 0); return d === "2" ? c : d === "1" ? t : (t || c); };
      const out: Record<string, unknown> = { ok: true, contract_id: C, stores: null, classifications: null, errors: [] as string[] };
      const errs = out.errors as string[];
      try {
        const t1 = await getContractToken(C, "timecard.stores:read");
        const r1 = await fetch(`${API_BASE}/${C}/timecard/stores?limit=100`, { headers: { Authorization: `Bearer ${t1}` } });
        if (!r1.ok) errs.push(`事業所の設定を読めません HTTP ${r1.status} ${(await r1.text()).slice(0, 160)}`);
        else {
          const j1 = await r1.json(); const arr: any[] = Array.isArray(j1) ? j1 : (Array.isArray(j1?.stores) ? j1.stores : []);
          const list: unknown[] = [];
          for (let x of arr) {
            const id = String(x.storeId ?? x.id ?? "");
            if (!("autoBreakTimeDivision" in x)) {   // 一覧に設定が入っていないときは、事業所ごとに読む
              const rd = await fetch(`${API_BASE}/${C}/timecard/stores/${id}`, { headers: { Authorization: `Bearer ${t1}` } });
              if (rd.ok) { const d = await rd.json(); x = { ...x, ...(Array.isArray(d) ? d[0] : (d?.store ?? d)) }; } else errs.push(`事業所 ${id} を読めません HTTP ${rd.status}`);
            }
            list.push({ id, name: String(x.storeName ?? x.name ?? ""), enabled: "autoBreakTimeDivision" in x ? isOn(x) : null, setting: pick(x) });
          }
          out.stores = list;
        }
      } catch (e) { errs.push("事業所: " + String((e as Error).message ?? e).slice(0, 200)); }
      try {
        const t2 = await getContractToken(C, "timecard.settings:read");
        const r2 = await fetch(`${API_BASE}/${C}/timecard/employee_classifications?limit=100`, { headers: { Authorization: `Bearer ${t2}` } });
        if (!r2.ok) errs.push(`従業員区分の設定を読めません HTTP ${r2.status} ${(await r2.text()).slice(0, 160)}`);
        else {
          const list: unknown[] = [];
          const j2 = await r2.json();
          for (const c of (Array.isArray(j2) ? j2 : (j2?.employeeClassifications ?? j2?.employee_classifications ?? [])) as any[]) {
            const id = String(c.employeeClassificationId ?? c.id ?? ""); const own = c.autoBreakTimeSettingFlag === true || c.autoBreakTimeSettingFlag === "1" || c.autoBreakTimeSettingFlag === 1;
            let detail: any = null;
            if (own) { const rd = await fetch(`${API_BASE}/${C}/timecard/employee_classifications/${id}`, { headers: { Authorization: `Bearer ${t2}` } }); detail = rd.ok ? await rd.json() : null; if (!rd.ok) errs.push(`従業員区分 ${id} を読めません HTTP ${rd.status}`); }
            list.push({ id, name: String(c.employeeClassificationName ?? c.name ?? ""), own_setting: own, enabled: own ? (detail ? isOn(detail) : null) : false, setting: detail ? pick(detail) : null, raw_flag: c.autoBreakTimeSettingFlag ?? null });
          }
          out.classifications = list;
        }
      } catch (e) { errs.push("従業員区分: " + String((e as Error).message ?? e).slice(0, 200)); }
      return json(out);
    }

    if (body.action === "wage_pull_all") {
      if (!isAdmin) return json({ ok: false, error: "forbidden" }, 403);
      const sb = svc();
      const offset = Math.max(0, Number(body.offset ?? 0) || 0);
      const limit = Math.min(30, Math.max(1, Number(body.limit ?? 15) || 15));
      const storeMap = await loadStoreMapPending(sb, reqContract);
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      const { data: linksAll } = await sb.from("employee_smaregi_links").select("user_id,smaregi_staff_id,effective_to,users(is_active)").eq("contract_id", C).order("user_id");
      const links = (linksAll ?? []).filter((l: any) => (!l.effective_to || l.effective_to >= today) && l.users?.is_active);
      const total = links.length;
      const slice = links.slice(offset, offset + limit);
      const token = await getToken(C);
      let imported = 0, drift = 0, matched = 0, conflicts = 0, skippedStore = 0, unsupported = 0, persons = 0, withWage = 0;
      // 2026-11-12: 未承認の賃金行を正式登録しない（app_settings.employee_change.wage_import_hold=true のときだけ。既定 false＝これまでどおり）
      //   有効のとき: スマレジにだけある行は、初期投入（wage_initial_import_users が返す人）以外は取り込まず、外部変更の控え（hr_wage_external_report）に記録する
      //   dry_run=true: 何も書かずに件数だけ返す（切り替え前の確認用）
      const dryRun = body.dry_run === true;
      const { data: ecfg } = await sb.from("app_settings").select("value").eq("key", "employee_change").maybeSingle();
      // 2026-11-13 取り込みの誤操作防止:
      //   wage_import_precheck=true（設定）または protect_unconfirmed=true（画面から）→ スイッチ B が false でも、スマレジにだけある行は正式登録せず、未承認の変更として記録する（保護を強める向きにだけ働く）
      //   record_only=true → 未承認の変更の記録と照合の記録だけを行い、賃金の表には 1 行も書かない（追加も、番号の結び付けもしない）
      const recordOnly = body.record_only === true;
      const holdOn = ecfg?.value?.wage_import_hold === true || ecfg?.value?.wage_import_precheck === true || body.protect_unconfirmed === true || recordOnly || body.hold_preview === true && dryRun;
      let initialUsers = new Set<string>();
      if (holdOn) {
        const { data: iu, error: iuErr } = await sb.rpc("wage_initial_import_users", { p_contract: C, p_users: slice.map((l: any) => l.user_id) });
        if (!iuErr) initialUsers = new Set(((iu ?? []) as string[]).map(String));   // 取れなかったときは空＝全員を初期投入ではない扱い（安全側＝取り込まない）
      }
      // 2026-11-12（OFF に戻したとき）: 未解決（open）の控えがある人は、スイッチが false でも保留を続ける（保留中の行を、勝手に正式な賃金にしない）。
      //   控えの表が無い・読めないときは空＝これまでどおり（SQL を外したあとは旧い動きに戻る）
      const carryUsers = new Set<string>();
      if (!holdOn && slice.length) {
        const { data: ox, error: oxErr } = await sb.from("wage_external_changes").select("user_id").eq("contract_id", C).eq("status", "open").in("user_id", slice.map((l: any) => l.user_id));
        if (!oxErr) for (const x of (ox ?? []) as any[]) carryUsers.add(String(x.user_id));
      }
      const checkedUsers: string[] = []; const externalItems: Record<string, unknown>[] = []; let held = 0, deletedRows = 0;
      const previewRows: Record<string, unknown>[] = [];
      const unreadUsers: string[] = [];   // 2026-11-12 開発 2: スマレジを読めなかった人（給与確定前の関所が、その人だけを保留にするために使う）
      const driftRows: { user_id: string; row_id: string; contract_id: string }[] = [];
      const errors: string[] = [];
      const jst = () => new Date().toISOString();
      for (const l of slice) {
        try {
          const r = await api(C, token, `/staffs/${l.smaregi_staff_id}`);
          const raw = await r.json().catch(() => null);
          if (!r.ok) { errors.push(`スタッフ${l.smaregi_staff_id}: 取得失敗(${r.status})`); unreadUsers.push(String(l.user_id)); continue; }
          const st = Array.isArray(raw) ? raw[0] : raw;
          const list = ((st?.wageApply ?? []) as any[]).map((w) => ({
            id: String(w.wageApplyId), division: Number(w.division), storeId: w.storeId ? String(w.storeId) : null,
            effectiveDate: String(w.effectiveDate ?? "").slice(0, 10), wage: Number(w.wage),
            holidayWage: w.holidayWage === null || w.holidayWage === undefined || w.holidayWage === "" ? null : Number(w.holidayWage),
          }));
          persons++;
          // 判定は共有の部品（_shared/wage-reconcile.ts。保留が無効のときは、これまでの取り込みと同じ結果になることをテストで確認済み）
          const { data: mine } = await sb.from("employee_wage_settings").select("*").eq("user_id", l.user_id).eq("contract_id", C);
          const hf = holdFor(holdOn, carryUsers.has(String(l.user_id)), initialUsers.has(String(l.user_id)));
          const holdUser = hf.holdEnabled;
          const rc = reconcileWages(list, (mine ?? []) as any, { today, storeMap, holdEnabled: hf.holdEnabled, initialAllowed: hf.initialAllowed, scope: "current_future" });
          unsupported += rc.counts.unsupported; skippedStore += rc.counts.skipped_store; matched += rc.counts.matched; conflicts += rc.counts.conflicts; drift += rc.counts.drift;
          held += rc.counts.held; deletedRows += rc.counts.deleted;
          if (rc.counts.with_wage) withWage++;
          for (const d of rc.drift) if (driftRows.length < 300) driftRows.push({ user_id: l.user_id, row_id: d.row_id, contract_id: C });
          if (dryRun || recordOnly) { if (dryRun) imported += rc.inserts.length; }
          else {
            for (const ins of rc.inserts) {
              const { error } = await sb.from("employee_wage_settings").insert({ user_id: l.user_id, contract_id: C, division: ins.division, store_id: ins.store_id, wage: ins.wage, holiday_wage: ins.holiday_wage, effective_date: ins.effective_date, smaregi_wage_apply_id: ins.smaregi_wage_apply_id, sync_status: "synced", synced_at: jst() });
              if (error) errors.push(`スタッフ${l.smaregi_staff_id}: 取り込めません(${error.message.slice(0, 80)})`); else imported++;
            }
            for (const k of rc.links) await sb.from("employee_wage_settings").update({ smaregi_wage_apply_id: k.smaregi_wage_apply_id, sync_status: "synced", sync_error: null, synced_at: jst() }).eq("id", k.row_id);
          }
          if (holdUser) { checkedUsers.push(String(l.user_id)); for (const x of rc.external) externalItems.push({ user_id: l.user_id, ...x }); }
          // 試し読み（dry_run）のとき: どの人のどの行が保留・初期投入になるかを、金額なしで返す（切り替え前の確認用）
          if (dryRun) { for (const x of rc.external) previewRows.push({ user_id: l.user_id, kind: x.kind, division: x.division, effective_date: x.effective_date, future: x.effective_date > today });
            if (hf.initialAllowed) for (const x of rc.inserts) previewRows.push({ user_id: l.user_id, kind: "initial_import", division: x.division, effective_date: x.effective_date, future: x.effective_date > today }); }
        } catch (e) { errors.push(`スタッフ${l.smaregi_staff_id}: ${String((e as Error).message ?? e).slice(0, 100)}`); if (!unreadUsers.includes(String(l.user_id))) unreadUsers.push(String(l.user_id)); }
      }
      // 保留が有効: 読めた人ぶんの外部変更（未承認の新しい行・金額の違い・行の削除）を控えに記録する。見つからなくなったものは「一致を確認」で閉じる
      let externalReport: unknown = null;
      if (!dryRun && checkedUsers.length) {
        const { data: rp, error: rpErr } = await sb.rpc("hr_wage_external_report", { p_contract: C, p_checked: checkedUsers, p_items: externalItems, p_source: "wage_pull_all" });
        if (rpErr) errors.push(`未承認の変更を記録できません(${rpErr.message.slice(0, 100)})`); else externalReport = rp;
      }
      const next = offset + slice.length;
      // 2026-11-12 開発 2: 照合の記録（いつ・最後まで読めたか・読めなかった人）。給与確定前の関所が使う。試し読みは記録しない。記録の関数が無い（SQL 未適用）ときは何もしない
      if (!dryRun) {
        try { await sb.rpc("hr_wage_reconcile_log", { p_contract: C, p_offset: offset, p_total: total, p_processed: slice.length, p_persons: persons, p_unread: unreadUsers, p_unmapped: skippedStore, p_done: next >= total, p_hold: holdOn, p_source: "wage_pull_all" }); } catch (_e) { /* 記録できなくても取り込みは続ける */ }
      }
      return json({ ok: true, contract_id: C, total, offset, next_offset: next, done: next >= total, processed: slice.length, persons, with_wage: withWage, imported, drift, drift_rows: driftRows, matched, conflicts, skipped_unmapped_store: skippedStore, unsupported_rows: unsupported, errors,
        hold_enabled: holdOn, dry_run: dryRun, record_only: recordOnly, protect_supported: true, held, deleted_rows: deletedRows, external_report: externalReport,
        ...(dryRun ? { preview_rows: previewRows } : {}), hold_carryover_users: carryUsers.size, initial_allowed_users: holdOn ? slice.filter((l: any) => initialUsers.has(String(l.user_id))).length : 0 });
    }

    if (body.action === "wage_push" || body.action === "wage_pull" || body.action === "wage_update" || body.action === "wage_delete") {
      // 認可: CEO/HQ。加えて wage_push・wage_pull（読み取り）は service_role キーからも呼べる（LINEの返信で賃金を登録する line-webhook、
      //   2026-11-09 からは Slack 入社ワークフローの EF onboarding-notify が内部から呼ぶ。賃金の保存と操作者の権限確認は呼び出し側＝RPC hr_save_wage で済んでいる）
      const isServiceWage = (body.action === "wage_push" || body.action === "wage_pull") && (req.headers.get("Authorization") ?? "").includes(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? " ");
      if (!isAdmin && !isServiceWage) return json({ ok: false, error: "forbidden" }, 403);
      const uid = String(body.user_id ?? "");
      if (!uid) return json({ ok: false, error: "user_id required" }, 400);
      const sb = svc();
      let staffId = "";
      const { data: lk } = await sb.from("employee_smaregi_links").select("smaregi_staff_id").eq("user_id", uid).eq("contract_id", C).is("effective_to", null).maybeSingle();
      if (lk?.smaregi_staff_id) staffId = String(lk.smaregi_staff_id);
      else if (IS_DEFAULT) {
        const { data: pr } = await sb.from("employee_profiles").select("smaregi_staff_id").eq("user_id", uid).maybeSingle();
        if (pr?.smaregi_staff_id) staffId = String(pr.smaregi_staff_id);
      }
      if (!staffId) return json({ ok: false, error: "この契約のスマレジにまだ登録されていません" }, 400);
      const storeMap = await loadStoreMapPending(sb, reqContract);   // スマレジの事業所ID → 店舗UUID（今日が空なら予約済みの対応）
      const reverse: Record<string, string> = {};              // 店舗UUID → スマレジの事業所ID
      for (const [smId, stId] of Object.entries(storeMap)) if (!reverse[stId]) reverse[stId] = smId;
      const token = await getToken(C);
      const errText = async (r: Response) => { const t = await r.text(); try { const j = JSON.parse(t); return `${j.title ?? ""} ${j.detail ?? ""}`.trim() || t.slice(0, 200); } catch (_) { return t.slice(0, 200); } };
      // スマレジの現在の賃金設定（正規化）
      const fetchWageApply = async () => {
        const r = await api(C, token, `/staffs/${staffId}`);
        const raw = await r.json().catch(() => null);
        if (!r.ok) throw new Error(`スマレジの従業員情報を取得できません(${r.status}): ${JSON.stringify(raw).slice(0, 160)}`);
        const st = Array.isArray(raw) ? raw[0] : raw;
        const list: any[] = st?.wageApply ?? [];
        return list.map((w) => ({
          id: String(w.wageApplyId), division: Number(w.division), storeId: w.storeId ? String(w.storeId) : null,
          effectiveDate: String(w.effectiveDate ?? "").slice(0, 10), wage: Number(w.wage), holidayWage: w.holidayWage === null || w.holidayWage === undefined || w.holidayWage === "" ? null : Number(w.holidayWage),
        }));
      };

      if (body.action === "wage_pull") {
        let list;
        try { list = await fetchWageApply(); } catch (e) { return json({ ok: false, error: String((e as Error).message ?? e) }, 500); }
        const { data: mine } = await sb.from("employee_wage_settings").select("*").eq("user_id", uid).eq("contract_id", C);
        const keyOf = (division: number, storeUuid: string | null, d: string) => `${division}|${storeUuid ?? ""}|${d}`;
        const have: Record<string, any> = {};
        for (const m of mine ?? []) have[keyOf(m.division, m.store_id, m.effective_date)] = m;
        const names: Record<string, string> = {};
        const { data: stn } = await sb.from("stores").select("id,name"); (stn ?? []).forEach((x: any) => { names[x.id] = x.name; });
        const out: any[] = []; let imported = 0, skipped = 0, conflicts = 0, unsupported = 0;
        // 2026-11-12: 未承認の賃金行を正式登録しない（wage_import_hold。既定 false＝これまでどおり）
        const todayP = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
        const { data: ecfgP } = await sb.from("app_settings").select("value").eq("key", "employee_change").maybeSingle();
        const holdOnP = ecfgP?.value?.wage_import_hold === true || ecfgP?.value?.wage_import_precheck === true || body.protect_unconfirmed === true;   // 2026-11-13: 取り込み前チェックが有効なら、1 人ぶんの取り込みでも同じ保護
        let holdThis = false; let heldCount = 0; let carryP = false;
        if (holdOnP) {
          const { data: iu, error: iuErr } = await sb.rpc("wage_initial_import_users", { p_contract: C, p_users: [uid] });
          holdThis = iuErr ? true : !((iu ?? []) as string[]).map(String).includes(String(uid));
        } else {
          // スイッチが false でも、未解決（open）の控えがある人は保留を続ける（表が無い・読めないときはこれまでどおり）
          const { data: ox, error: oxErr } = await sb.from("wage_external_changes").select("id").eq("contract_id", C).eq("status", "open").eq("user_id", uid).limit(1);
          carryP = !oxErr && (ox ?? []).length > 0; holdThis = carryP;
        }
        const cfIds = new Set(currentAndFuture(list.filter((w: any) => wageSupportedShared(w)), todayP, (w: any) => `${w.division}|${w.storeId ?? ""}`, (w: any) => w.effectiveDate).map((w: any) => w.id));
        for (const w of list) {
          if (!wageSupported(w)) { unsupported++; out.push({ ...w, note: "営業時間帯別・事業所別や休日賃金つきの日給は取り込み対象外" }); continue; }
          const storeUuid = w.storeId ? (storeMap[w.storeId] ?? null) : null;
          if (w.storeId && !storeUuid) { skipped++; out.push({ ...w, note: "管理システムに対応する店舗がありません" }); continue; }
          const k = keyOf(w.division, storeUuid, w.effectiveDate), ex = have[k];
          const row = { ...w, store_id: storeUuid, store_name: storeUuid ? names[storeUuid] : null };
          if (ex && (ex.wage !== w.wage || (ex.holiday_wage ?? null) !== (w.holidayWage ?? null))) {
            if (ex.sync_status === "synced") { // 正本は管理システム: 上書きしない。ズレとして返す（直すときは wage_update で管理システムの値をスマレジへ）
              conflicts++; out.push({ ...row, note: `スマレジの値が管理システムと違います（管理システム ${ex.wage}円）`, drift: true, row_id: ex.id });
            } else { conflicts++; out.push({ ...row, note: `管理システム側に未反映の値があります（${ex.wage}円）` }); }
          } else if (!ex) {
            // 2026-11-12: 保留が有効で初期投入でない人は、取り込まない（未承認の変更として控えに記録するのは下でまとめて）
            if (holdThis) {
              if (cfIds.has(w.id)) { heldCount++; out.push({ ...row, note: body.import === true ? "未承認の変更として保留しました（正式な賃金にはしていません。本部の確認が必要です）" : "未承認の変更（スマレジにだけある行。取り込むと保留になります）", held: true }); }
              else out.push({ ...row, note: "過去の履歴（取り込み対象外）" });
              continue;
            }
            if (body.import === true) {
              await sb.from("employee_wage_settings").insert({ user_id: uid, contract_id: C, division: w.division, store_id: storeUuid, wage: w.wage, holiday_wage: w.division === 0 ? w.holidayWage : null, effective_date: w.effectiveDate, smaregi_wage_apply_id: w.id, sync_status: "synced", synced_at: new Date().toISOString() });
              imported++;
            }
            out.push({ ...row, note: body.import === true ? "取り込みました" : "取り込み対象" });
          } else {
            if (!ex.smaregi_wage_apply_id && body.import === true) await sb.from("employee_wage_settings").update({ smaregi_wage_apply_id: w.id, sync_status: "synced", sync_error: null, synced_at: new Date().toISOString() }).eq("id", ex.id);
            out.push({ ...row, note: "一致" });
          }
        }
        // 保留が有効で「取り込む」を押したとき: この人の外部変更（未承認の新しい行・金額の違い・行の削除）を控えに記録する（読むだけの確認では記録しない）
        let externalReport: unknown = null;
        if ((holdOnP || carryP) && body.import === true) {
          const rc = reconcileWages(list as any, (mine ?? []) as any, { today: todayP, storeMap, holdEnabled: true, initialAllowed: !holdThis, scope: "current_future" });
          const { data: rp, error: rpErr } = await sb.rpc("hr_wage_external_report", { p_contract: C, p_checked: [uid], p_items: rc.external.map((x) => ({ user_id: uid, ...x })), p_source: "wage_pull" });
          externalReport = rpErr ? { ok: false, error: rpErr.message.slice(0, 100) } : rp;
        }
        return json({ ok: true, contract_id: C, staffId, count: list.length, imported, skipped, conflicts, unsupported, wages: out, hold_enabled: holdOnP, hold_carryover: carryP, held: heldCount, external_report: externalReport });
      }

      // ---- wage_update / wage_delete（1行の修正・削除）----
      if (body.action === "wage_delete" || body.action === "wage_update") {
        const id = String(body.id ?? "");
        const { data: row } = await sb.from("employee_wage_settings").select("*").eq("id", id).eq("user_id", uid).eq("contract_id", C).maybeSingle();
        if (!row) return json({ ok: false, error: "賃金設定が見つかりません" }, 404);
        if (Number(row.division) === 2 && await monthlyWageHold(sb, uid)) {
          return json({ ok: false, error: MONTHLY_HOLD_MSG, hold: "monthly_wage" }, 409);   // スマレジへは何も送っていない
        }
        if (body.action === "wage_delete") {
          if (row.smaregi_wage_apply_id) {
            const dr = await api(C, token, `/staffs/${staffId}/wage_apply/${encodeURIComponent(String(row.smaregi_wage_apply_id))}`, { method: "DELETE" });
            if (!dr.ok && dr.status !== 404) return json({ ok: false, error: `スマレジの賃金設定を削除できません(${dr.status}): ${await errText(dr)}` }, 500);
          }
          const { error: de } = await sb.from("employee_wage_settings").delete().eq("id", id);
          if (de) return json({ ok: false, error: "管理システムの行を削除できません: " + de.message }, 500);
          return json({ ok: true, deleted: true });
        }
        // wage_update: 検証して行を更新（反映待ちへ）→ 下の wage_push と同じ処理でこの1行だけ反映
        const wage = body.wage === undefined ? row.wage : Number(body.wage);
        const holiday = body.holiday_wage === undefined ? row.holiday_wage : (body.holiday_wage === null || body.holiday_wage === "" ? null : Number(body.holiday_wage));
        const date = body.effective_date === undefined ? row.effective_date : String(body.effective_date).slice(0, 10);
        if (!Number.isInteger(wage) || wage <= 0 || wage > 100000000) return json({ ok: false, error: "金額が不正です" }, 400);
        if (row.division === 0 && wage > 100000) return json({ ok: false, error: `時給が大きすぎます（${wage}円）。月給は「月給」で入力してください` }, 400);
        if (holiday !== null && (!Number.isInteger(holiday) || holiday < 0)) return json({ ok: false, error: "休日賃金が不正です" }, 400);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < "2000-01-01") return json({ ok: false, error: "適用開始日が不正です" }, 400);
        if ((row.division === 2 || row.division === 1) && date.slice(8) !== "01") return json({ ok: false, error: `${row.division === 2 ? "月給" : "日給"}の適用開始日は月初日（1日）にしてください` }, 400);
        const { error: ue } = await sb.from("employee_wage_settings").update({ wage, holiday_wage: row.division === 0 ? holiday : null, effective_date: date, sync_status: "pending", sync_error: null, updated_at: new Date().toISOString() }).eq("id", id);
        if (ue) return json({ ok: false, error: /duplicate|unique/i.test(ue.message) ? "同じ条件（区分・店舗・適用開始日）の賃金設定が既にあります" : ue.message }, 400);
        body.id = id; // ↓で、この1行だけを反映
      }

      // ---- wage_push ----
      let rowsQ = sb.from("employee_wage_settings").select("*").eq("user_id", uid).eq("contract_id", C).in("sync_status", ["pending", "error"]);
      if (body.action === "wage_update" && body.id) rowsQ = rowsQ.eq("id", String(body.id));
      const { data: rowsAll } = await rowsQ.order("effective_date");
      // 月給の止め: 止めているあいだは、月給の行を送らない（送る待ちに月給が紛れても、スマレジへ出さない）
      const holdMonthly = (rowsAll ?? []).some((r: { division: number }) => Number(r.division) === 2) ? await monthlyWageHold(sb, uid) : false;
      const rows = (rowsAll ?? []).filter((r: { division: number }) => !(holdMonthly && Number(r.division) === 2));
      if (!rows?.length) return json({ ok: true, contract_id: C, staffId, pushed: 0, failed: 0, results: [], held_monthly: holdMonthly ? (rowsAll ?? []).length : 0 });
      const results: any[] = [];
      let existing: any[] | null = null;
      const mark = async (id: string, patch: Record<string, unknown>) => { await sb.from("employee_wage_settings").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id); };
      for (const r of rows) {
        try {
          let applyId: string | null = r.smaregi_wage_apply_id ? String(r.smaregi_wage_apply_id) : null;
          let dateAdjusted: { requested: string; applied: string } | null = null;   // 2026-11-09: 救済で適用開始日がスマレジ側の日付に変わったとき（呼び出し側が確認待ちにする）
          const smStore = r.store_id ? (reverse[r.store_id] ?? null) : null;
          if (r.division === 0 && r.store_id && !smStore) throw new Error("この契約に対応するスマレジの事業所がありません（店舗の対応を確認してください）");
          // 2026-11-18 月給は、固定残業代（管理システムの あり／なし／未設定）に合わせて送る。付けずに送るとスマレジの固定残業代が消える（実測）ため、送る前に計画を立てる
          let fixedPlan: FixedPlan | null = null;
          const readMonthly = async () => {
            const gr = await api(C, token, `/staffs/${staffId}`); const raw = await gr.json().catch(() => null); const st = Array.isArray(raw) ? raw[0] : raw;
            // deno-lint-ignore no-explicit-any
            return (st?.wageApply ?? []).filter((w: any) => Number(w.division) === 2).map((w: any) => ({ id: String(w.wageApplyId), date: String(w.effectiveDate ?? "").slice(0, 10), wage: Number(w.wage), flag: w.fixedOvertimeWageFlag ?? null, amount: w.fixedOvertimeWage ?? null,
              flags: [w.fixedWageStatutoryOvertimeFlag, w.fixedWageMidnightFlag, w.fixedWagePrescribedHolidayFlag, w.fixedWageStatutoryHolidayFlag, w.fixedWageMonth45HourOvertimeFlag, w.fixedWageMonth60HourOvertimeFlag] }));
          };
          if (r.division === 2) {
            // deno-lint-ignore no-explicit-any
            const cur = (await readMonthly()).find((w: any) => (applyId ? w.id === applyId : w.date === r.effective_date)) ?? null;
            fixedPlan = planFixedWage(r, cur);
            if (fixedPlan.kind === "refuse") throw new Error(fixedPlan.reason);
          }
          const fixedBody = fixedPlan && fixedPlan.kind === "send" ? { fixedWage: fixedPlan.fixedWage } : {};
          // 月給(2)・日給(1) は事業所なし・休日賃金なし（2026-11-09 日給を追加。POST/PUT の body は月給と同じ形）
          const putBody: Record<string, unknown> = r.division === 2 || r.division === 1
            ? { division: r.division, effectiveDate: r.effective_date, wage: r.wage, ...fixedBody }
            : { division: 0, effectiveDate: r.effective_date, wage: r.wage, ...(smStore ? { storeId: smStore } : {}), ...(r.holiday_wage !== null && r.holiday_wage !== undefined ? { holidayWage: r.holiday_wage } : {}) };
          const put = async (id: string) => {
            const rr = await api(C, token, `/staffs/${staffId}/wage_apply/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(putBody) });
            if (rr.ok) return;
            const t = await errText(rr);
            // スマレジの「初期設定」（新しく登録したスタッフに自動で付く賃金設定）は適用開始時期を変えられない（400「初期設定のため適用開始時期は変更できません」）。
            //   その初期設定の本当の適用開始時期を読み直し、その日付で金額だけ更新する。管理システム側の適用開始日はスマレジの実際の日付に合わせる（同じ条件の行が既にあれば更新できないのでエラーのまま）
            if (rr.status === 400 && /初期設定/.test(t)) {
              if (!existing) existing = await fetchWageApply();
              const init = existing.find((w) => w.id === id);
              if (init && init.effectiveDate && init.effectiveDate !== r.effective_date) {
                const retry = await api(C, token, `/staffs/${staffId}/wage_apply/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ ...putBody, effectiveDate: init.effectiveDate }) });
                if (retry.ok) {
                  const { error: de } = await sb.from("employee_wage_settings").update({ effective_date: init.effectiveDate, updated_at: new Date().toISOString() }).eq("id", r.id);
                  if (de) throw new Error(`スマレジは更新しましたが、管理システムの適用開始日を ${init.effectiveDate} に直せませんでした（同じ条件の行が既にあります）`);
                  dateAdjusted = { requested: r.effective_date, applied: init.effectiveDate };   // 2026-11-09: 「成功」ではなく差異として返す（ユーザー指示）
                  return;
                }
                throw new Error(`賃金設定の更新に失敗(${retry.status}): ${await errText(retry)}`);
              }
            }
            throw new Error(`賃金設定の更新に失敗(${rr.status}): ${t}`);
          };
          if (applyId) {
            await put(applyId);
          } else {
            const postBody = r.division === 2 || r.division === 1
              ? { division: r.division, effectiveDate: r.effective_date, wage: r.wage, ...fixedBody }
              : smStore
                ? { division: 0, effectiveDate: r.effective_date, settings: [{ storeId: smStore, wage: r.wage, ...(r.holiday_wage !== null && r.holiday_wage !== undefined ? { holidayWage: r.holiday_wage } : {}) }] }
                : { division: 0, effectiveDate: r.effective_date, wage: r.wage };
            const rr = await api(C, token, `/staffs/${staffId}/wage_apply`, { method: "POST", body: JSON.stringify(postBody) });
            if (rr.status === 201) {
              const j = await rr.json().catch(() => ({}));
              applyId = String((j.wageApplyIds ?? [])[0] ?? "") || null;
              // 事業所未指定の時給は、登録時に休日賃金を送れないため、休日賃金があれば作成直後に更新で入れる
              if (applyId && r.division === 0 && !smStore && r.holiday_wage !== null && r.holiday_wage !== undefined) await put(applyId);
            } else if (rr.status === 400) { // 同じ適用開始日の設定が既にある等: 既存を探して更新
              if (!existing) existing = await fetchWageApply();
              const hit = existing.find((w) => w.division === r.division && (w.storeId ?? null) === (smStore ?? null) && w.effectiveDate === r.effective_date);
              if (!hit) throw new Error(`賃金設定の登録に失敗(400): ${await errText(rr)}`);
              applyId = hit.id; await put(hit.id);
            } else throw new Error(`賃金設定の登録に失敗(${rr.status}): ${await errText(rr)}`);
          }
          // 2026-11-18 月給は、送ったあとにスマレジを読み直して照合する。1 項目でも違えば「エラー」（同期済みにしない）
          if (r.division === 2 && fixedPlan) {
            // deno-lint-ignore no-explicit-any
            const back = (await readMonthly()).find((w: any) => w.id === applyId) ?? null;
            const bad = verifyFixedWage(r, fixedPlan, back);
            if (bad.length) throw new Error("スマレジへ送りましたが、読み直しの照合で違いがあります: " + bad.join("・"));
          }
          await mark(r.id, { sync_status: "synced", sync_error: null, synced_at: new Date().toISOString(), smaregi_wage_apply_id: applyId });
          results.push({ id: r.id, ok: true, wageApplyId: applyId, ...(dateAdjusted ? { date_adjusted: dateAdjusted } : {}) });
        } catch (e) {
          const msg = String((e as Error).message ?? e).slice(0, 300);
          await mark(r.id, { sync_status: "error", sync_error: msg });
          results.push({ id: r.id, ok: false, error: msg });
        }
      }
      const failed = results.filter((x) => !x.ok).length;
      const dateAdjustedCount = results.filter((x) => x.date_adjusted).length;   // 2026-11-09: 適用開始日がスマレジ側の初期設定の日付に変わった行の数（0 以外なら呼び出し側で確認を促す）
      return json({ ok: failed === 0, contract_id: C, staffId, pushed: results.length - failed, failed, date_adjusted: dateAdjustedCount, results }, failed ? 500 : 200);
    }

    return json({ ok: false, error: "unknown action" }, 400);
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});