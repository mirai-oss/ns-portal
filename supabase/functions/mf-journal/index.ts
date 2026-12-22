// 請求書 → マネーフォワード仕訳登録（2026-08-27新規）
//
// invoices.html「🧾 仕訳を作成」ボタンから呼ばれる。以下のactionを持つ:
//   - "accounts": 勘定科目一覧（GET /api/v3/accounts）をそのまま返す（②勘定科目から直接選ぶ場合用）
//   - "suggest" : 過去の仕訳（当期分）からvendor_nameに一致する最有力候補を1件だけ返す（初期表示用）
//   - "list_journals": 過去の仕訳（当期＋前期）をキーワード検索し、複数件を一覧で返す
//                 （①「仕訳日記帳から選ぶ」モード用。空欄なら直近の仕訳を新しい順に返す）
//   - "list_departments"（2026-08-31追加）: キーワードを問わず、過去の仕訳に登場した部門一覧だけを返す。
//                 マネーフォワードには部門マスタ取得APIが無いため代用。仕訳辞書（テンプレート）を
//                 特定の請求書と無関係に作成・編集する画面（invoices.html設定タブ）で使う
//   - "create"  : 実際に仕訳を登録する（POST /api/v3/journals）。branchesは複数行（複合仕訳/振替伝票）に対応。
//                 呼び出し前にinvoice_can_access()で権限確認。成功したらinvoices.mf_journal_id等を更新し
//                 invoice_audit_logsへ記録。invoices.linked_hq_step_idが設定されていれば、その本部タスクの
//                 工程も呼び出しユーザー自身のJWTで完了させる（hq_task_stepsのRLS/トリガーをそのまま経由）
//   - "search_hq_steps": 本部タスクの工程をキーワード検索する（紐付け選択用。未完了のみ）
//   - "list_tenants": 連携済みの事業者（テナント）一覧を返す（mf_oauth_tokensの行一覧。トークン自体は含めない）
//   - "linked_invoices": body.step_idsの配列を渡すと、メールから紐付けられた請求書（存在すれば）を
//                 まとめて返す。tasks.html（本部タスクボード）が工程一覧描画時にN+1にならないよう
//                 一括問い合わせする想定（2026-08-27・担当Eからの連携依頼に対応）
//   - "create_standalone": メールに紐付かない請求書（本部タスクから直接アップロードした写真等・
//                 会計タブの「アップロード請求書」単独利用の両方）の仕訳登録。
//                 body: {tenant_id, linked_hq_step_id(任意・2026-08-31から必須ではない), vendor_name,
//                 branches, transaction_date, remark, voucher_files:[{file_name,file_data(base64)}],
//                 email_id(任意・2026-09-01のC-8から。1メールに複数請求書がある場合、2件目以降を
//                 このactionで登録しつつ元のメールにも紐付けたいときに渡す)}。
//                 invoicesに新規行(email_idは指定が無ければnull)を作成し、通常のcreateと同じく
//                 MFへ仕訳登録→証憑添付。linked_hq_step_idを渡した場合のみ、その本部タスクの工程も自動完了する
//                 【2026-09-04時点】このactionは請求書処理タブからは呼ばれなくなった（下記
//                 intake_uploadに置き換え）。給与仕訳（payrollPreviewSubmit）専用として残置。
//   - "intake_upload"（2026-09-04新規）: 「共通請求書詳細への完全統合」指示書対応。アップロード
//                 請求書タブの取込専用action。invoices行の作成＋証憑保存のみを行い、マネーフォワード
//                 への仕訳登録は一切行わない（登録は共通invoice詳細のcreateアクションのみで行う）。
//                 body: {vendor_name?, invoice_number?, amount?, due_date?, corporation_id?, store_id?,
//                 voucher_files:[{file_name,file_data(base64)}]（1件以上必須）}
//
//   - "delete_journal"（2026-10-08新規・ユーザー要望「解除したらMF側の仕訳も削除」）:
//                 body: {journal_id, dry_run?}。このシステムが登録した仕訳（invoices / payroll_journal_records /
//                 ar_receivables のいずれかのmf_journal_idに記録があるもの）だけを DELETE /api/v3/journals/{id}
//                 で削除し、成功したら（または既にMF側に無ければ）システム側の仕訳登録の記録も解除する。
//                 【決算期間ガード】仕訳の会計計上日が今期の開始日より前（＝決算期間を過ぎている）なら、
//                 MFにも触れず403(period_closed)で拒否する（削除・編集不可の指示）。dry_run=trueは判定だけ行い何も変更しない。
//
// 複数事業者対応（2026-08-27）: accounts/suggest/list_journals/createはbody.tenant_idで
// どの事業者（有限会社トーホーエージェンシー='default'、株式会社N-Style='nstyle'等）かを指定できる。
// 省略時は'default'（後方互換）。事業者ごとにmf_oauth_tokensの行が分かれている。
//
// 認証: userClient(req)でinvoice_can_access()を満たすか確認してから処理する（他の請求書系Function共通）
// マネーフォワードのアクセストークンは_shared/mf.tsのgetValidAccessToken()で取得（自動リフレッシュ込み）
import { createClient } from "npm:@supabase/supabase-js@2";
import { BS_ACCOUNT_RE } from "../_shared/bs-account.ts";
import { getValidAccessToken, mfFetch } from "../_shared/mf.ts";
import { periodGuard } from "../_shared/mf-fiscal.ts";
import { clearSeisanForInvoice, seisanApiCall, seisanFrozen } from "../_shared/seisan-lines.ts";
import { clearDirectPlForInvoice } from "../_shared/pl-direct.ts";
import { dateRange, fetchOutflows, matchPayments, type PayItem, type Rule } from "../_shared/payment-match.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const userClient = (req: Request) =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });

// テナントごとの会計期間の開始月。MF側は「日付レンジが登録済みの会計期間をまたぐ／
// どの期間にも収まらない」とAPIがエラー(invalid_query_parameter_value: "Given date is
// not matching any accounting periods")を返すため、テナントごとに正しい開始月を
// 持たせる必要がある。
// 2026-09-08・ユーザー報告「N-Styleの請求書で仕訳ができない」を機に、実際にMF APIへ
// 日付レンジを変えながら直接probeして判明した事実:
//   有限会社トーホーエージェンシー(default) = 4月始まり（4/1〜翌3/31が1期）
//   株式会社N-Style(nstyle)               = 8月始まり（8/1〜翌7/31が1期）
// 従来は全テナント一律で4月始まり固定だったため、N-Styleでは当期の検索(fiscalYearStart〜
// today)そのものが「どの期間にも属さない日付」として毎回失敗していた（2026-09-02のコメントで
// 「間欠的な失敗」と誤って推測されていたものの正体もこれ）。未知のテナントは従来どおり
// 4月始まりを既定にする（後方互換）
const FISCAL_YEAR_START_MONTH: Record<string, number> = {
  default: 4,
  nstyle: 8,
  sk: 3,          // 2026-12-15: SKは期首3月・決算2月（社長確認）
  livegate: 11,   // 2026-10-17: LiveGateのMF（実機確認: 2025-10〜11の範囲だけエラー＝期首は11月）
};
function fiscalYearStartMonth(tenantId: string): number {
  return FISCAL_YEAR_START_MONTH[tenantId] ?? 4;
}
// 今期の開始日。MF側は会計期間外の日付をstart_dateに渡すとエラーになるため。
function fiscalYearStart(tenantId: string): string {
  const startMonth = fiscalYearStartMonth(tenantId); // 1-12
  const now = new Date();
  const curMonth = now.getUTCMonth() + 1; // 1-12（UTC基準の簡易判定。JST運用のみのため実用上問題なし）
  const y = curMonth >= startMonth ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return `${y}-${String(startMonth).padStart(2, "0")}-01`;
}
// 決算期間を過ぎているか（2026-10-08・削除/編集ガード用）。仕訳の会計計上日が今期の開始日より前なら
// 「前の決算期間の仕訳」とみなす。日付が取れない場合は安全側（＝閉じている扱い）に倒す。
function isPeriodClosed(transactionDate: string | null | undefined, tenantId: string): boolean {
  const d = String(transactionDate ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;
  return d < fiscalYearStart(tenantId);
}
// 2026-12-15（社長指示）決算を過ぎた前期の日付での仕訳登録のガード。
//  申告期限（前期の決算月の翌々月の末日）まで: 確認のアラート（409 period_warning）。画面で「登録する」を選ぶと confirm_closed_period=true で再送され、登録できる。
//  申告期限を過ぎた前期の日付: 登録できない（403 period_locked）。削除・編集は従来どおり前期は不可。
function periodGate(tenantId: string, transactionDate: string, body: any): Response | null {
  const jstToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const g = periodGuard(tenantId, transactionDate, jstToday);
  if (g.status === "locked") {
    return json({ error: `この日付（${String(transactionDate).slice(0, 10)}）は、決算が終わり申告期限（${g.deadline}）も過ぎた前期のため、登録できません。日付を確認してください。`, period_locked: true, period_end: g.period_end, deadline: g.deadline }, 403);
  }
  if (g.status === "warn" && body?.confirm_closed_period !== true) {
    return json({ error: `この日付（${String(transactionDate).slice(0, 10)}）は、決算が終わった前期（期末 ${g.period_end}）です。申告期限（${g.deadline}）までは登録できますが、前期の数字が動きます。本当に登録しますか？`, period_warning: true, period_end: g.period_end, deadline: g.deadline }, 409);
  }
  return null;
}
// 前期の開始日。当期分だけだと検索範囲が狭いため、履歴検索(list_journals/suggest)は前期も含めて探す
function prevFiscalYearStart(tenantId: string): string {
  const startMonth = fiscalYearStartMonth(tenantId);
  const now = new Date();
  const curMonth = now.getUTCMonth() + 1;
  const y = (curMonth >= startMonth ? now.getUTCFullYear() : now.getUTCFullYear() - 1) - 1;
  return `${y}-${String(startMonth).padStart(2, "0")}-01`;
}
// 前期の終了日（＝今期開始日の前日）。2026-09-08修正：従来は前期の検索範囲の終了日に
// 今期開始日をそのまま使っており（例: 2025-04-01〜2026-04-01）、これは前期・今期の
// 2つの会計期間をまたぐ日付レンジになるためMF APIに拒否されていた。ただしこの前期検索の
// 失敗は呼び出し側で握りつぶされ「前期分0件」として静かに扱われていた（=実害としては
// 当期分の検索結果は返るため気づかれにくかった）ため、実データprobeで見つけて今回あわせて修正
function prevFiscalYearEnd(tenantId: string): string {
  const [y, m, d] = fiscalYearStart(tenantId).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}
function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function branchSummary(br: any): string {
  const d = br.debitor, c = br.creditor;
  const side = (s: any) => s ? `${s.account_name ?? "?"}${s.sub_account_name ? "/" + s.sub_account_name : ""} ${(s.value ?? 0).toLocaleString()}円${s.department_name ? "（" + s.department_name + "）" : ""}` : "?";
  return `${side(d)} ／ ${side(c)}`;
}
function branchToTemplate(br: any) {
  const side = (s: any) => s ? {
    account_id: s.account_id, account_name: s.account_name,
    sub_account_id: s.sub_account_id, sub_account_name: s.sub_account_name,
    department_id: s.department_id, department_name: s.department_name,
    tax_id: s.tax_id, tax_name: s.tax_name, // 2026-09-02追加（税率のAPI連携）
    value: s.value,
  } : null;
  return { debit: side(br.debitor), credit: side(br.creditor), remark: br.remark };
}

// 部門一覧を直接取得（2026-08-31追加）。GET /api/v3/departmentsには departments.read スコープが必要で、
// 従来の連携（mf-oauth-authorize経由の再認可がまだの事業者）には無いため、その場合はnullを返す。
// 呼び出し側は、nullなら従来どおり仕訳履歴から実際に使われた部門をスキャンする方式にフォールバックする
// （ユーザー報告「会計入力の部門プルダウンに一部の部門が出ない」＝一度もMF側の仕訳で使われたことのない
// 部門がスキャン方式では拾えないのが原因だったための対応。再認可すれば自動でこちらが使われるようになる）
// 明細行（branches）の組み立て＋検証（2026-08-31拡張）。
// これまでは1行=借方1つ＋貸方1つを必ずペアで持ち、同額しか組めなかった（「手数料1900+手数料100→
// 買掛金2000」のような、借方複数行を貸方1行にまとめる書き方ができなかった＝ユーザー報告により発覚）。
// MoneyForwardの公式OpenAPI仕様（CRUDJournalLineスキーマ）を確認したところ、1行の中でcreditor/debitorは
// どちらもrequired指定が無く、借方だけ・貸方だけの行を作れる構造だったため、それに合わせて拡張した。
// 後方互換: 呼び出し側が旧形式（{debit,credit,amount}=借方貸方同額のペア行）を送ってきても、
// 各サイドのvalueが無ければ b.amount を使うフォールバックでそのまま動く。
// 全体の貸借バランス（借方合計=貸方合計）は行ごとではなくbranches全体で検証する
// 2026-10-16: 貸借対照表(BS)の科目（売掛金・買掛金・預金・前払費用など）には部門を付けない（ユーザー指示）。
// 勘定科目IDから名前を引いて判定し、BS科目の側の部門IDは外してMFへ送る（損益の科目には従来どおり部門を付ける）。
// 2026-12-10: BS科目の税区分は必ず「対象外」にする。対象外の税区分IDも一緒に調べて Set の exemptTaxId に持たせる。
async function fetchBsAccountIds(accessToken: string): Promise<Set<string> & { exemptTaxId?: string | null }> {
  const ids: Set<string> & { exemptTaxId?: string | null } = new Set<string>();
  try {
    const taxes = await fetchTaxesDirect(accessToken);
    ids.exemptTaxId = (taxes ?? []).find((t) => /対象外/.test(t.name))?.id ?? null;
  } catch (_) { ids.exemptTaxId = null; }
  try {
    const res = await mfFetch("/api/v3/accounts", accessToken);
    const data = await res.json();
    if (res.ok) for (const a of data.accounts ?? []) if (BS_ACCOUNT_RE.test(String(a.name ?? "").normalize("NFKC"))) ids.add(String(a.id));
  } catch (_) { /* 取得できなければ従来どおり（部門はそのまま） */ }
  return ids;
}
function buildFlexibleBranches(rawBranches: any[], defaultRemark: string, fallbackRemark: string, bsIds: Set<string> = new Set()):
  { ok: true; branches: any[]; totalDebit: number; totalCredit: number } | { ok: false; error: string } {
  if (!rawBranches.length) return { ok: false, error: "明細行が0件です" };
  let totalDebit = 0, totalCredit = 0;
  const branches: any[] = [];
  for (const b of rawBranches) {
    const hasDebit = !!b?.debit;
    const hasCredit = !!b?.credit;
    if (!hasDebit && !hasCredit) return { ok: false, error: "各行に借方または貸方の少なくとも一方を入力してください" };
    const dAmt = hasDebit ? Number(b.debit.value ?? b.amount) : null;
    const cAmt = hasCredit ? Number(b.credit.value ?? b.amount) : null;
    if (hasDebit && (!b.debit.account_id || !Number.isFinite(dAmt) || (dAmt as number) <= 0)) {
      return { ok: false, error: "借方の勘定科目・金額を正しく入力してください" };
    }
    if (hasCredit && (!b.credit.account_id || !Number.isFinite(cAmt) || (cAmt as number) <= 0)) {
      return { ok: false, error: "貸方の勘定科目・金額を正しく入力してください" };
    }
    const departmentId = (hasDebit && bsIds.has(String(b.debit.account_id))) ? null : (b.department_id || null);
    // 2026-09-02追加: 税区分（tax_id）のAPI連携。department_idと同じく明細行（branch）の階層に
    // 置く設計にした（invoices.html側の既存の部門選択と全く同じデータの流れ方に揃えるため）。
    // CRUDJournalLineDetailsのtax_idフィールド（公式OpenAPI仕様で確認済み）にそのまま渡す。
    // 未指定なら従来どおり勘定科目の既定税区分がMF側で適用される。
    // BS科目（前払費用など）の側は、指定された税区分に関係なく必ず「対象外」にする（対象外のIDが取れないときは税区分を付けない＝MF既定）
    const bsExempt = (bsIds as any).exemptTaxId ?? null;
    const taxId = (hasDebit && bsIds.has(String(b.debit.account_id))) ? bsExempt : (b.tax_id || null);
    // 2026-09-02追加: 貸方側にも部門・税区分を持てるように（ユーザー報告「貸方のほうは部門とか
    // 税率とか出てこない」に対応）。department_id/tax_idは従来どおり借方用、貸方用は別の
    // credit_department_id/credit_tax_idで独立して指定できる（CRUDJournalLineDetailsは
    // debitor/creditorそれぞれが自分のdepartment_id/tax_idを持てる構造のため）
    const creditDepartmentId = (hasCredit && bsIds.has(String(b.credit.account_id))) ? null : (b.credit_department_id || null);
    const creditTaxId = (hasCredit && bsIds.has(String(b.credit.account_id))) ? bsExempt : (b.credit_tax_id || null);
    const remark = (b.remark || defaultRemark || fallbackRemark || "").slice(0, 100);
    const out: any = { remark };
    if (hasDebit) {
      out.debitor = { account_id: b.debit.account_id, value: Math.round(dAmt as number), ...(b.debit.sub_account_id ? { sub_account_id: b.debit.sub_account_id } : {}), ...(departmentId ? { department_id: departmentId } : {}), ...(taxId ? { tax_id: taxId } : {}) };
      totalDebit += Math.round(dAmt as number);
    }
    if (hasCredit) {
      out.creditor = { account_id: b.credit.account_id, value: Math.round(cAmt as number), ...(b.credit.sub_account_id ? { sub_account_id: b.credit.sub_account_id } : {}), ...(creditDepartmentId ? { department_id: creditDepartmentId } : {}), ...(creditTaxId ? { tax_id: creditTaxId } : {}) };
      totalCredit += Math.round(cAmt as number);
    }
    branches.push(out);
  }
  if (Math.round(totalDebit) !== Math.round(totalCredit)) {
    return { ok: false, error: `借方合計（${totalDebit.toLocaleString()}円）と貸方合計（${totalCredit.toLocaleString()}円）が一致していません` };
  }
  return { ok: true, branches, totalDebit, totalCredit };
}

async function fetchDepartmentsDirect(accessToken: string): Promise<{ id: string; name: string }[] | null> {
  try {
    const res = await mfFetch("/api/v3/departments", accessToken);
    if (!res.ok) return null;
    const data = await res.json();
    const list = data.departments ?? (Array.isArray(data) ? data : []);
    if (!Array.isArray(list)) return null;
    return list.map((d: any) => ({ id: d.id, name: d.name })).filter((d: any) => d.id && d.name);
  } catch (_e) {
    return null;
  }
}
// 税区分一覧を取得（2026-09-02追加。ユーザー報告「仕訳辞書で税率の設定が無い」に対応）。
// GET /api/v3/taxes には departments.read と同様に専用スコープ mfc/accounting/taxes.read が必要
// （公式OpenAPI仕様で確認済み）。未認可の連携（再認可がまだの事業者）の場合はnullを返し、
// 呼び出し側は税区分選択欄そのものを出さない（部門一覧のような代用手段がAPI上に無いため）
async function fetchTaxesDirect(accessToken: string): Promise<{ id: string; name: string; tax_rate: number | null }[] | null> {
  try {
    const res = await mfFetch("/api/v3/taxes?available=true", accessToken);
    if (!res.ok) return null;
    const data = await res.json();
    const list = data.taxes ?? (Array.isArray(data) ? data : []);
    if (!Array.isArray(list)) return null;
    return list.map((t: any) => ({ id: t.id, name: t.name, tax_rate: t.tax_rate ?? null })).filter((t: any) => t.id && t.name);
  } catch (_e) {
    return null;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "JSONの読み取りに失敗しました" }, 400); }
  const action = body?.action;

  // すべてのactionで呼び出し元の権限を確認（invoice_can_access()と同じ判定をRPC経由で）
  const uc = userClient(req);
  const { data: canAccess, error: accessErr } = await uc.rpc("invoice_can_access");
  if (accessErr || canAccess !== true) return json({ error: "権限がありません" }, 403);

  try {
    // マネーフォワードへの問い合わせを伴わないactionは先に処理する（MF未連携でも動くように）
    if (action === "list_tenants") {
      const db = svc();
      const { data, error } = await db.from("mf_oauth_tokens").select("id, label, updated_at").order("label");
      if (error) return json({ error: "事業者一覧の取得に失敗しました: " + error.message }, 500);
      return json({ success: true, tenants: (data ?? []).map((t) => ({ id: t.id, label: t.label || t.id })) });
    }

    if (action === "linked_invoices") {
      // 本部タスクの工程IDの配列を受け取り、メールから紐付けられた請求書（invoices.linked_hq_step_id）が
      // あればその内容（仕訳登録済みかどうか含む）を返す。tasks.htmlが工程一覧を描画するときに
      // まとめて1回で問い合わせる想定（1件ずつ問い合わせるとN+1になるため）
      const stepIds: string[] = Array.isArray(body?.step_ids) ? body.step_ids : [];
      if (!stepIds.length) return json({ success: true, invoices: [] });
      const { data, error } = await uc.from("invoices")
        .select("id, linked_hq_step_id, vendor_name, amount, invoice_status, mf_journal_id, mf_journal_number, mf_tenant_id, email_id")
        .in("linked_hq_step_id", stepIds);
      if (error) return json({ error: "取得に失敗しました: " + error.message }, 500);
      return json({ success: true, invoices: data ?? [] });
    }

    if (action === "search_hq_steps") {
      const keyword: string = (body?.keyword ?? "").trim();
      if (!keyword) return json({ success: true, results: [] });
      // 工程タイトル一致・親タスクタイトル一致の両方を探して統合する（会社名がどちら側の
      // タイトルに入っているか分からないため）。工程が未完了、かつ親タスクが未着手/進行中
      // （status in todo,doing）のものだけ対象＝完了済みタスクの中の工程は候補に出さない
      const [byStep, byTask] = await Promise.all([
        uc.from("hq_task_steps")
          .select("id, title, due_date, task:hq_tasks!inner(id, title, corp, target_date, status)")
          .ilike("title", `%${keyword}%`).is("completed_at", null).in("task.status", ["todo", "doing"]).limit(20),
        uc.from("hq_task_steps")
          .select("id, title, due_date, task:hq_tasks!inner(id, title, corp, target_date, status)")
          .ilike("task.title", `%${keyword}%`).is("completed_at", null).in("task.status", ["todo", "doing"]).limit(20),
      ]);
      const merged = new Map<string, any>();
      for (const r of [...(byStep.data ?? []), ...(byTask.data ?? [])]) merged.set(r.id, r);
      return json({ success: true, results: Array.from(merged.values()) });
    }

    // 2026-09-06新規：ユーザー要望「マネーフォワード側で仕訳が削除されていたら、こちらの
    // 紐付けも解除して未登録の状態に戻ってほしい」に対応。get_journalで404（削除済みと推測）
    // だったときに、確認ボタンを押してもらった上でこのactionを呼び、invoices側の仕訳紐付け
    // 列だけをクリアする（PL反映等の別の記録には触れない＝ユーザー指示の範囲に留める）。
    // マネーフォワードへ問い合わせる必要は無いため、tenant_id・accessToken取得より前に置く
    // （MF連携そのものが切れている場合でも紐付け解除はできるようにするため）
    if (action === "unlink_journal") {
      const invoiceId = body?.invoice_id;
      if (!invoiceId) return json({ error: "invoice_idは必須です" }, 400);
      const { data: inv, error: invErr } = await uc.from("invoices")
        .select("id, email_id, mf_journal_number").eq("id", invoiceId).maybeSingle();
      if (invErr) return json({ error: "確認に失敗しました: " + invErr.message }, 500);
      if (!inv) return json({ error: "対象が見つからないか権限がありません" }, 403);

      const db = svc();
      // 2026-11-27: 仕訳を解除するときは、精算書へ入れた行も外す（残ると登録し直したときに二重になる）。発行済み・振込済みなら中止
      const cleared = await clearSeisanForInvoice(db, invoiceId, Deno.env.get("PL_SYNC_TOKEN"), seisanApiCall);
      if (!cleared.ok) return json({ error: "紐付けの解除を中止しました: " + cleared.error }, 409);
      const plc = await clearDirectPlForInvoice(db, invoiceId);
      if (!plc.ok) return json({ error: "紐付けの解除を中止しました: " + plc.error }, 409);
      const { error: updErr } = await db.from("invoices").update({
        mf_journal_id: null, mf_journal_number: null, mf_journal_created_at: null,
        mf_debit_accounts: null, mf_registration_error: null, mf_registration_error_at: null,
        updated_at: new Date().toISOString(),
      }).eq("id", invoiceId);
      if (updErr) return json({ error: "紐付け解除に失敗しました: " + updErr.message }, 500);

      await db.from("invoice_audit_logs").insert({
        entity_type: "invoice_email", entity_id: inv.email_id, action: "mf_journal_unlinked", actor_type: "human",
        note: `マネーフォワード側で仕訳が見つからなかったため、仕訳の紐付けを解除しました（元の伝票番号: ${inv.mf_journal_number ?? "-"}）。会計・仕訳は未登録の状態に戻りました`,
      });
      return json({ success: true });
    }

    // delete_journal（2026-10-08）: システムで解除した仕訳をMF側からも削除する。
    // 対象はこのシステムが登録した仕訳（記録のあるmf_journal_id）に限る＝任意のIDは消せない。
    if (action === "delete_journal") {
      const journalId = String(body?.journal_id ?? "");
      if (!journalId) return json({ error: "journal_idは必須です" }, 400);
      const dryRun = body?.dry_run === true;
      // 呼び出しユーザー自身の権限（RLS）で記録を探す
      const [invR, payR, arR] = await Promise.all([
        uc.from("invoices").select("id, email_id, mf_tenant_id, mf_journal_number").eq("mf_journal_id", journalId).limit(1),
        uc.from("payroll_journal_records").select("user_id, year_month").eq("mf_journal_id", journalId).limit(1),
        uc.from("ar_receivables").select("id").eq("mf_journal_id", journalId).limit(1),
      ]);
      const inv = invR.data?.[0] ?? null, pay = payR.data?.[0] ?? null, ar = arR.data?.[0] ?? null;
      if (!inv && !pay && !ar) return json({ error: "このシステムで登録した仕訳として確認できないため、削除できません（権限がない、または既に解除済みの可能性があります）", not_tracked: true }, 403);
      const delTenant: string = inv?.mf_tenant_id || body?.tenant_id || "default";
      let delToken: string;
      try {
        ({ accessToken: delToken } = await getValidAccessToken(delTenant));
      } catch (e) {
        return json({ error: "マネーフォワード未連携、またはトークン更新に失敗しました: " + String(e) }, 502);
      }
      // 1) MF側の現状を確認（会計計上日の取得＝決算期間の判定にも使う）
      const gRes = await mfFetch(`/api/v3/journals/${journalId}`, delToken);
      const gData = await gRes.json().catch(() => ({}));
      let alreadyGone = false;
      let txDate: string | null = null;
      let journalNumber: any = inv?.mf_journal_number ?? null;
      if (!gRes.ok) {
        const errList = Array.isArray((gData as any)?.errors) ? (gData as any).errors : [];
        const notFound = gRes.status === 404 || errList.some((e: any) =>
          e?.code === "invalid_request_path_parameter" && String(e?.message || "").includes("does not exist"));
        if (!notFound) {
          return json({ error: `マネーフォワードの仕訳の状態を確認できなかったため、削除しませんでした（status ${gRes.status}: ${JSON.stringify(gData).slice(0, 300)}）`, status: gRes.status }, 502);
        }
        alreadyGone = true; // MF側に既に無い＝システム側の記録だけ解除すればよい
      } else {
        const gj = (gData as any).journal ?? {};
        txDate = gj.transaction_date ?? null;
        journalNumber = gj.number ?? journalNumber;
        // 2) 決算期間ガード: 今期より前の仕訳は削除も編集もさせない
        if (isPeriodClosed(txDate, delTenant)) {
          return json({ error: `この仕訳は決算期間を過ぎている（会計計上日 ${txDate ?? "不明"}・今期は ${fiscalYearStart(delTenant)} 以降）ため、削除・編集できません`, period_closed: true, transaction_date: txDate }, 403);
        }
      }
      // 2026-11-27: 請求書の仕訳で、精算書の行が発行済み・振込済みの月にあるときは、仕訳を消さない
      if (inv) {
        const { data: sr, error: srErr } = await svc().from("invoice_pl_reflections")
          .select("reflection_route, seisan_store_name, year_month, sheet_synced_at").eq("invoice_id", inv.id).eq("reflection_route", "seisan");
        if (srErr) return json({ error: "精算書への登録状況を確認できなかったため、削除しませんでした: " + srErr.message }, 500);
        const free = await seisanFrozen(svc(), (sr ?? []) as any[]);
        if (!free.ok) return json({ error: "仕訳を削除しませんでした。" + free.error }, 409);
      }
      if (dryRun) return json({ success: true, dry_run: true, already_gone: alreadyGone, period_closed: false, transaction_date: txDate, journal_number: journalNumber });
      // 3) MF側を削除（既に無ければスキップ）
      if (!alreadyGone) {
        const dRes = await mfFetch(`/api/v3/journals/${journalId}`, delToken, { method: "DELETE" });
        if (!dRes.ok) {
          const dData = await dRes.json().catch(() => ({}));
          return json({ error: `マネーフォワード側の仕訳を削除できませんでした。システム側の記録は残してあります（status ${dRes.status}: ${JSON.stringify(dData).slice(0, 300)}）`, status: dRes.status }, 502);
        }
      }
      // 4) システム側の記録を解除
      const db = svc();
      const cleared: string[] = [];
      if (inv) {
        const { error: uErr } = await db.from("invoices").update({
          mf_journal_id: null, mf_journal_number: null, mf_journal_created_at: null,
          mf_debit_accounts: null, mf_registration_error: null, mf_registration_error_at: null,
          updated_at: new Date().toISOString(),
        }).eq("id", inv.id);
        if (uErr) return json({ error: "MF側は削除しましたが、請求書の仕訳紐付け解除に失敗しました: " + uErr.message, mf_deleted: true }, 500);
        cleared.push("invoice");
        const sc = await clearSeisanForInvoice(db, inv.id, Deno.env.get("PL_SYNC_TOKEN"), seisanApiCall);
        if (!sc.ok) return json({ error: "MF側の仕訳は削除しましたが、精算書の行を消せませんでした: " + sc.error, mf_deleted: true }, 500);
        const pc = await clearDirectPlForInvoice(db, inv.id);
        if (!pc.ok) return json({ error: "MF側の仕訳は削除しましたが、PLの行を取り消せませんでした: " + pc.error, mf_deleted: true }, 500);
        await db.from("invoice_audit_logs").insert({
          entity_type: "invoice_email", entity_id: inv.email_id, action: "mf_journal_deleted", actor_type: "human",
          note: `マネーフォワードの仕訳を削除しました（伝票番号: ${journalNumber ?? "-"}${alreadyGone ? "・MF側には既に無かったため記録のみ解除" : ""}）。会計・仕訳は未登録の状態に戻りました。`,
        });
      }
      if (ar) {
        const { error: aErr } = await db.from("ar_receivables").update({ mf_journal_id: null, mf_journal_number: null, mf_journal_created_at: null }).eq("mf_journal_id", journalId);
        if (aErr) return json({ error: "MF側は削除しましたが、売上入金の仕訳紐付け解除に失敗しました: " + aErr.message, mf_deleted: true }, 500);
        cleared.push("receivable");
      }
      if (pay) {
        const { error: pErr } = await db.from("payroll_journal_records").delete().eq("mf_journal_id", journalId);
        if (pErr) return json({ error: "MF側は削除しましたが、給与仕訳の登録記録の解除に失敗しました: " + pErr.message, mf_deleted: true }, 500);
        cleared.push("payroll");
      }
      return json({ success: true, deleted: !alreadyGone, already_gone: alreadyGone, cleared, journal_number: journalNumber });
    }

    // 以降のactionはマネーフォワードへ問い合わせる。どの事業者（テナント）かをtenant_idで指定
    // （省略時は最初に連携した'default'＝有限会社トーホーエージェンシー）
    const tenantId: string = body?.tenant_id || "default";
    let accessToken: string;
    try {
      ({ accessToken } = await getValidAccessToken(tenantId));
    } catch (e) {
      return json({ error: "マネーフォワード未連携、またはトークン更新に失敗しました: " + String(e) }, 502);
    }

    if (action === "accounts") {
      const res = await mfFetch("/api/v3/accounts", accessToken);
      const data = await res.json();
      if (!res.ok) return json({ error: "勘定科目の取得に失敗しました", detail: data }, 502);
      return json({ success: true, accounts: data.accounts ?? [] });
    }

    // get_journal（2026-09-03追加）: 既に登録済みの仕訳を、実際にマネーフォワード側でどう登録されたか
    // 確認できるようにクリックしたら開けるプレビュー用。GET /api/v3/journals/{id}（公式OpenAPI仕様で
    // 確認済み・journal.writeスコープで利用可）をそのまま呼び、既存のbranchToTemplate()で
    // 借方/貸方の表示用データに整形する（仕訳辞書のプレビューと同じ形式なので画面側の表示ロジックを流用できる）
    if (action === "get_journal") {
      const journalId = body?.journal_id;
      if (!journalId) return json({ error: "journal_idは必須です" }, 400);
      // 注意: マネーフォワードのIDは既にパーセントエンコード済みの文字列がそのまま返ってくる仕様
      // （実データで確認済み）のため、encodeURIComponent()で二重エンコードしない。そのままパスに埋め込む
      const res = await mfFetch(`/api/v3/journals/${journalId}`, accessToken);
      const data = await res.json().catch(() => ({}));
      // 2026-09-06修正：ユーザー報告「登録済み仕訳の内容を見ようとしたら『仕訳の取得に失敗
      // しました』としか出ず、マネーフォワード側で削除されたのか単なるエラーなのか分からない」
      // に対応。従来はdetail（MFからの実際の応答）を画面に一切出しておらず、404（削除済み・
      // 存在しない）と他のエラー（トークン切れ等）を区別できなかった。res.statusと実際の
      // 応答内容をそのままエラーメッセージに含めるよう修正
      if (!res.ok) {
        const detailText = typeof data === "object" ? JSON.stringify(data).slice(0, 300) : String(data).slice(0, 300);
        // 2026-09-06実機確認で判明：マネーフォワードは「このIDの仕訳は存在しない」場合でも
        // 404ではなく400（errors配列にcode:"invalid_request_path_parameter"、
        // message:"The given id does not exist for this office."）を返すことがある
        // （実際にユーザーが遭遇したケースで確認済み）。404だけでなくこのパターンも
        // 「見つからない＝削除されている可能性が高い」として扱う
        const errList = Array.isArray((data as any)?.errors) ? (data as any).errors : [];
        const notFoundByBody = errList.some((e: any) =>
          e?.code === "invalid_request_path_parameter" && String(e?.message || "").includes("does not exist"));
        const notFound = res.status === 404 || notFoundByBody;
        const hint = notFound
          ? "（マネーフォワード側でこの仕訳が削除されている、または別の事業者のIDになっている可能性があります）"
          : res.status === 401
          ? "（マネーフォワードとの連携が切れている可能性があります。設定タブから再連携してください）"
          : "";
        return json({ error: `仕訳の取得に失敗しました${hint}（status ${res.status}: ${detailText}）`, status: res.status, not_found: notFound, detail: data }, 502);
      }
      const j = data.journal ?? {};
      const branches = (j.branches ?? []).map(branchToTemplate);
      return json({ success: true, branches, transaction_date: j.transaction_date ?? null, journal_number: j.number ?? null, memo: j.memo ?? null,
        period_closed: isPeriodClosed(j.transaction_date, tenantId) });
    }

    if (action === "suggest" || action === "list_journals" || action === "list_departments") {
      // list_departments（2026-08-31追加）: キーワードに関係なく、過去の仕訳に登場した部門一覧だけを返す。
      // マネーフォワードには部門マスタを直接取得するAPIが無いため、履歴から集めて代用。
      // 仕訳辞書（invoices.html設定タブ）でテンプレートを作るとき、特定の請求書に紐づかない
      // 状態でも部門を選べるようにするために追加した
      const keyword: string = (body?.vendor_name ?? body?.keyword ?? "").trim();
      if (action === "suggest" && !keyword) return json({ success: true, match: null, departments: [] });

      // 部門一覧・税区分一覧の直接取得を先に試す（成功すればこちらを優先＝全件確実に出る）
      const [directDepartments, directTaxes] = await Promise.all([
        fetchDepartmentsDirect(accessToken),
        fetchTaxesDirect(accessToken),
      ]);
      // 2026-09-02緊急修正: list_departmentsアクションは本来ここから先の仕訳履歴（journals）取得を
      // 一切必要としない（部門一覧の直接取得が失敗した場合の代用スキャン用だけに使っていた）にも
      // 関わらず、これまで無条件で「前期＋当期の2期分・per_page=500」という重い仕訳履歴取得を
      // 直列で必須にしていたため、その取得がマネーフォワード側で偶発的に失敗する（タイムアウト等）
      // たびに、既に取得済みの部門・税区分データもろとも502エラーで丸ごと失われていた。
      // これが「N-Styleで部門・税率が反映されない（実際は間欠的に失敗していた）」の実際の原因
      // だったため、list_departmentsで直接取得が両方とも成功した場合は仕訳履歴の取得自体を
      // スキップするようにした（suggest/list_journalsは仕訳検索そのものが目的のため従来どおり必須）
      const needJournals = action !== "list_departments" || !(directDepartments && directDepartments.length);
      let journals: any[] = [];
      if (needJournals) {
        // 前期＋当期の2期分をまとめて検索（前期・当期をまたいで1回のGETで取れる範囲か未確認のため
        // 念のため2回に分けて取得しマージする。件数が多い場合はper_pageの上限に注意）
        const [resCur, resPrev] = await Promise.all([
          mfFetch(`/api/v3/journals?start_date=${fiscalYearStart(tenantId)}&end_date=${todayStr()}&per_page=500&page=1`, accessToken),
          mfFetch(`/api/v3/journals?start_date=${prevFiscalYearStart(tenantId)}&end_date=${prevFiscalYearEnd(tenantId)}&per_page=500&page=1`, accessToken),
        ]);
        const [dataCur, dataPrev] = await Promise.all([resCur.json(), resPrev.json()]);
        if (!resCur.ok) return json({ error: "仕訳履歴の取得に失敗しました", detail: dataCur }, 502);
        journals = [...(dataCur.journals ?? []), ...(resPrev.ok ? (dataPrev.journals ?? []) : [])];
      }

      const deptMap = new Map<string, string>(); // id -> name
      const matches: any[] = [];
      let best: any = null;
      for (const j of journals) {
        for (const br of j.branches ?? []) {
          for (const side of [br.debitor, br.creditor]) {
            if (side?.department_id) deptMap.set(side.department_id, side.department_name ?? "");
          }
          const hay = [
            br.remark, br.debitor?.trade_partner_name, br.creditor?.trade_partner_name,
            br.debitor?.sub_account_name, br.creditor?.sub_account_name,
            br.debitor?.account_name, br.creditor?.account_name,
          ].filter(Boolean).join(" ");
          if (!keyword || hay.includes(keyword)) {
            const tmpl = branchToTemplate(br);
            if (!best || (j.transaction_date ?? "") >= (best._date ?? "")) best = { ...tmpl, _date: j.transaction_date };
            if (action === "list_journals") {
              matches.push({ journal_id: j.id, transaction_date: j.transaction_date, summary: branchSummary(br), template: tmpl });
            }
          }
        }
      }
      if (best) delete best._date;

      // 部門一覧: 直接取得（departments.readスコープ）が成功していればそちらを優先（全部門が確実に出る）。
      // 未認可でnullだった場合のみ、従来どおり仕訳履歴から実際に使われた部門をスキャンした結果を使う
      const departments = (directDepartments && directDepartments.length)
        ? directDepartments
        : Array.from(deptMap, ([id, name]) => ({ id, name }));
      // 税区分一覧: 部門と違い代用手段（仕訳履歴からのスキャン）が無いため、未認可（taxes.read無し）なら
      // そのまま空配列（呼び出し側は「まだ税率の連携ができていません」と案内する。2026-09-02追加）
      const taxes = directTaxes ?? [];

      if (action === "list_departments") {
        return json({ success: true, departments, taxes, searched_count: journals.length });
      }
      if (action === "list_journals") {
        matches.sort((a, b) => (a.transaction_date < b.transaction_date ? 1 : -1)); // 新しい順
        return json({ success: true, results: matches.slice(0, 30), searched_count: journals.length });
      }
      return json({
        success: true,
        match: best,
        departments,
        taxes,
        searched_count: journals.length,
      });
    }

    // 2026-09-06新設：請求書処理の速度改善指示（レーンP経由）への対応。
    // 従来、請求書詳細の「仕訳を作成」パネルを開くたびに、フロント側（mfjLoadForTenant）が
    // suggest・list_journals・（部門が空なら）list_departmentsを同じvendor_nameで3回別々に
    // 呼んでいたが、上のsuggest/list_journals/list_departmentsの実装を見れば分かるとおり、
    // 3つとも「同じ2期分（最大1000件）のマネーフォワード仕訳履歴を取得してスキャンする」
    // という全く同じ重い処理を、呼び出しごとに毎回やり直しているだけだった（match/departments/
    // taxes/resultsは元々同じ1回のスキャンで同時に求まる）。
    // このactionは、その3回分を1回の取得・1回のスキャンにまとめて返す（既存のsuggest/
    // list_journals/list_departments自体は他の呼び出し元（設定タブの仕訳辞書・仕訳検索欄等）
    // でそのまま使われ続けているため、動作を変えず新規追加のみで対応する＝既存動作への
    // 影響ゼロ）。ロジックは上のブロックと完全に同じ（意図的に重複させている。共通化して
    // 既存の3action側の挙動まで変えてしまうリスクを避けるため）
    // 2026-10-16新設：引き落とし・他行振込の自動照合（読み取りのみ。MFには何も書かない）。
    // 照合ロジックは _shared/payment-match.ts（定期実行 invoice-payment-scan と共通）。
    // 返す候補: single=1件に一致／bundle=まとめ払い／mismatch=振込先は合うが金額が合わない
    if (action === "payment_scan") {
      const items: PayItem[] = Array.isArray(body?.items) ? body.items.slice(0, 200) : [];
      if (!items.length) return json({ success: true, candidates: [], searched_count: 0 });
      const before = Number(body?.days_before ?? 5), after = Number(body?.days_after ?? 14);
      const range = dateRange(items, before, after);
      const dir = body?.direction === "in" ? "in" : "out";
      const fo = await fetchOutflows(accessToken, range.start, range.end, dir, tenantId);
      if ("error" in fo) return json({ error: fo.error, detail: fo.detail }, 502);
      const dbp = svc();
      const { data: rl } = await dbp.from("payment_match_rules").select("vendor_id, pattern").eq("tenant_id", tenantId);
      const { data: done } = await dbp.from("payment_match_candidates").select("journal_id").eq("status", "confirmed").eq("direction", dir);
      const usedJ = new Set((done ?? []).map((x: any) => x.journal_id));
      const candidates = matchPayments(items, fo.outflows.filter((o) => !usedJ.has(o.journal_id)), (rl ?? []) as Rule[], before, after);
      return json({ success: true, candidates, searched_count: fo.searched, range });
    }

    if (action === "journal_search") {
      const keyword: string = (body?.vendor_name ?? body?.keyword ?? "").trim();

      const [directDepartments, directTaxes] = await Promise.all([
        fetchDepartmentsDirect(accessToken),
        fetchTaxesDirect(accessToken),
      ]);
      const [resCur, resPrev] = await Promise.all([
        mfFetch(`/api/v3/journals?start_date=${fiscalYearStart(tenantId)}&end_date=${todayStr()}&per_page=500&page=1`, accessToken),
        mfFetch(`/api/v3/journals?start_date=${prevFiscalYearStart(tenantId)}&end_date=${prevFiscalYearEnd(tenantId)}&per_page=500&page=1`, accessToken),
      ]);
      const [dataCur, dataPrev] = await Promise.all([resCur.json(), resPrev.json()]);
      if (!resCur.ok) return json({ error: "仕訳履歴の取得に失敗しました", detail: dataCur }, 502);
      const journals = [...(dataCur.journals ?? []), ...(resPrev.ok ? (dataPrev.journals ?? []) : [])];

      const deptMap = new Map<string, string>();
      const matches: any[] = [];
      let best: any = null;
      for (const j of journals) {
        for (const br of j.branches ?? []) {
          for (const side of [br.debitor, br.creditor]) {
            if (side?.department_id) deptMap.set(side.department_id, side.department_name ?? "");
          }
          const hay = [
            br.remark, br.debitor?.trade_partner_name, br.creditor?.trade_partner_name,
            br.debitor?.sub_account_name, br.creditor?.sub_account_name,
            br.debitor?.account_name, br.creditor?.account_name,
          ].filter(Boolean).join(" ");
          if (!keyword || hay.includes(keyword)) {
            const tmpl = branchToTemplate(br);
            if (!best || (j.transaction_date ?? "") >= (best._date ?? "")) best = { ...tmpl, _date: j.transaction_date };
            matches.push({ journal_id: j.id, transaction_date: j.transaction_date, summary: branchSummary(br), template: tmpl });
          }
        }
      }
      if (best) delete best._date;
      matches.sort((a, b) => (a.transaction_date < b.transaction_date ? 1 : -1));

      const departments = (directDepartments && directDepartments.length)
        ? directDepartments
        : Array.from(deptMap, ([id, name]) => ({ id, name }));
      const taxes = directTaxes ?? [];

      return json({
        success: true,
        match: best,
        departments,
        taxes,
        results: matches.slice(0, 30),
        searched_count: journals.length,
      });
    }

    if (action === "create") {
      const invoiceId = body?.invoice_id;
      const transactionDate = body?.transaction_date || todayStr();
      const defaultRemark = (body?.remark ?? "").slice(0, 100);
      // branches: [{debit:{account_id,sub_account_id?,department_id?}, credit:{...}, amount, remark?}, ...]
      // 複数行を渡せば複合仕訳（振替伝票）になる。後方互換: 旧形式(debit/credit/amount直下)も1行として受け付ける
      const rawBranches: any[] = Array.isArray(body?.branches) && body.branches.length
        ? body.branches
        : (body?.debit && body?.credit ? [{ debit: body.debit, credit: body.credit, amount: body.amount, department_id: body.department_id }] : []);

      if (!invoiceId || !rawBranches.length) {
        return json({ error: "必要な項目が不足しています（明細行が0件です）" }, 400);
      }
      { const pgr = periodGate(tenantId, transactionDate, body); if (pgr) return pgr; }

      // 呼び出し元が本当にこの請求書を見れるか（RLS経由で）確認してからemail_idを取得
      const { data: inv, error: invErr } = await uc.from("invoices").select("id, email_id, mf_journal_id, vendor_name, linked_hq_step_id, intake_source, source_attachment_id").eq("id", invoiceId).maybeSingle();
      if (invErr) return json({ error: "確認に失敗しました: " + invErr.message }, 500);
      if (!inv) return json({ error: "対象が見つからないか権限がありません" }, 403);
      if (inv.mf_journal_id) return json({ error: "この請求書は既に仕訳登録済みです（重複登録防止）" }, 409);
      // 2026-12-12 二重登録の防止（サーバー側の本体）:
      // ① 別の人が処理中（メールの鍵を持っている・期限内）なら断る。
      // ② 「登録中」の印を1回の更新で確保する（同時に2人が押しても1人だけ取れる）。取れなければMFへ送らない。
      {
        const dbc = svc();
        let callerId: string | null = null;
        try { const { data: au0 } = await uc.auth.getUser((req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")); callerId = au0?.user?.id ?? null; } catch (_) { /* 取れなくても②で守る */ }
        if (inv.email_id && callerId) {
          const { data: em0 } = await dbc.from("invoice_emails").select("processing_user_id, lock_expires_at, mail_status").eq("id", inv.email_id).maybeSingle();
          // 「処理中」の鍵だけを見る（完了・対象外のあとに鍵の持ち主の記録が残っているだけのメールでは断らない＝2026-12-12 実際に社長が登録できなかった件の修正）
          if (em0?.mail_status === "processing" && em0.processing_user_id && em0.processing_user_id !== callerId && (!em0.lock_expires_at || new Date(em0.lock_expires_at).getTime() > Date.now())) {
            const { data: hu } = await dbc.from("users").select("name").eq("id", em0.processing_user_id).maybeSingle();
            return json({ error: `${hu?.name ?? "他の方"}さんがこのメールを処理中のため、登録できません。` }, 409);
          }
        }
        const staleIso = new Date(Date.now() - 3 * 60 * 1000).toISOString();
        const { data: claimed, error: claimErr } = await dbc.from("invoices")
          .update({ mf_registering_at: new Date().toISOString(), mf_registering_by: callerId })
          .eq("id", invoiceId).is("mf_journal_id", null)
          .or(`mf_registering_at.is.null,mf_registering_at.lt.${staleIso}`)
          .select("id");
        if (claimErr) return json({ error: "登録の準備に失敗しました: " + claimErr.message }, 500);
        if (!claimed?.length) return json({ error: "他の方がこの請求書を登録中です。少し待ってから、登録済みかを確認してください。" }, 409);
      }
      // 画面上で選んだが「保存」を押す前に「仕訳を作成」した場合に備え、リクエストの値を優先する
      const linkedHqStepId: string | null = (body?.linked_hq_step_id !== undefined ? body.linked_hq_step_id : inv.linked_hq_step_id) || null;

      const built = buildFlexibleBranches(rawBranches, defaultRemark, inv.vendor_name || "", await fetchBsAccountIds(accessToken));
      if (!built.ok) return json({ error: built.error }, 400);
      const { branches } = built;
      const mfBody = { journal: { transaction_date: transactionDate, journal_type: "journal_entry", branches } };

      const res = await mfFetch("/api/v3/journals", accessToken, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mfBody),
      });
      const data = await res.json();
      if (!res.ok) {
        const db = svc();
        await db.from("mf_sync_logs").insert({ action: "journal_create_failed", actor_type: "human", detail: { invoice_id: invoiceId, response: data } });
        // 2026-09-04追加：会計ダッシュボードの「MFエラー」カードが実データで判定できるよう、
        // invoices側にもエラー内容を記録する（従来はmf_sync_logsのみで一覧からは見えなかった）
        await db.from("invoices").update({ mf_registration_error: JSON.stringify(data).slice(0, 500), mf_registration_error_at: new Date().toISOString(), mf_registering_at: null, mf_registering_by: null }).eq("id", invoiceId);
        return json({ error: "マネーフォワードへの登録に失敗しました", detail: data }, 502);
      }

      const journalId = data?.id ?? data?.journal?.id ?? null;
      const journalNumber = data?.number ?? data?.journal?.number ?? null;

      const db = svc();
      // 借方に使った勘定科目名（PL連携対象科目かどうかの判定用メタ情報。フロントのアカウント一覧から
      // 送ってもらう＝MF側への送信には使わない。ラウンド5指示書§6.1・手数料→PL連携）
      const debitAccountNames: string[] = Array.isArray(body?.debit_account_names)
        ? body.debit_account_names.filter((x: any) => typeof x === "string" && x)
        : [];
      let approverId: string | null = null;
      try { const { data: au } = await uc.auth.getUser((req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")); approverId = au?.user?.id ?? null; } catch (_) { /* 取得できなくても登録は成功させる */ }
      await db.from("invoices").update({
        mf_journal_id: journalId, mf_journal_number: journalNumber, mf_journal_created_at: new Date().toISOString(), mf_tenant_id: tenantId,
        ...(approverId ? { approved_by: approverId, approved_at: new Date().toISOString() } : {}),   // 2026-10-17: 承認者（TK-216②）
        mf_registration_error: null, mf_registration_error_at: null, // 登録成功。過去のエラー記録があればクリアする
        mf_registering_at: null, mf_registering_by: null, // 登録中の印を外す
        ...(debitAccountNames.length ? { mf_debit_accounts: debitAccountNames } : {}),
        ...(linkedHqStepId !== inv.linked_hq_step_id ? { linked_hq_step_id: linkedHqStepId } : {}), // 未保存の選択を反映
      }).eq("id", invoiceId);
      await db.from("mf_sync_logs").insert({ action: "journal_create", actor_type: "human", detail: { invoice_id: invoiceId, journal_id: journalId } });
      // 2026-10-17（TK-222）: 承認のたびに、仕入高の月次確定（店舗×月・全取引先分が承認済みか）を判定させる。失敗しても登録は成功のまま
      try {
        const { data: sr } = await db.from("app_secrets").select("value").eq("key", "invoice_intake_secret").maybeSingle();
        if (sr?.value) {
          const kick = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/shiire-confirm-check`, { method: "POST", headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` }, body: JSON.stringify({ secret: sr.value }) }).catch(() => {});
          const er = (globalThis as any).EdgeRuntime; if (er?.waitUntil) er.waitUntil(kick);
        }
      } catch (_) { /* 判定の起動に失敗しても仕訳登録は成功 */ }
      await db.from("invoice_audit_logs").insert({
        entity_type: "invoice_email", entity_id: inv.email_id, action: "mf_journal_created", actor_type: "human",
        note: `マネーフォワードへ仕訳登録（伝票番号: ${journalNumber ?? "-"}）`,
      });

      // メールの添付（PDF/画像）を証憑としてマネーフォワードへ添付（2026-08-27・voucher.writeスコープ追加後に対応）
      // POST /api/v3/vouchers { journal_id, voucher_files:[{file_name, file_data(base64)}] }
      // attach_filesがfalse明示のときはスキップ（デフォルトは添付する）
      let voucherAttached = 0, voucherError: string | null = null;
      if (journalId && body?.attach_files !== false) {
        // 2026-09-04修正: アップロード請求書（email_id=null）の場合、従来
        // .eq("email_id", inv.email_id) は email_id=eq.null となり0件しか返らず、
        // 証憑が自動添付されない不具合があった。invoice_idでも紐付けられるようになった
        // ため（invoice_attachments.invoice_id）、email_idが無ければinvoice_idで探す
        // 2026-10-13修正（請求書自動処理）: メール自動取込で作った請求書（email_auto）は、自分のPDF（source_attachment_id）だけを証憑にする
        // （1通のメールに複数の請求書がある場合に、他の請求書のPDFまで添付されるのを防ぐ）。いずれの場合も、同じファイル（ハッシュ一致）は1つだけ添付する
        const attQuery = db.from("invoice_attachments").select("id, file_name, storage_path, mime_type, size_bytes, file_hash").order("created_at").limit(10);
        const { data: attsRaw } = (["email_auto", "upload_auto"].includes(inv.intake_source) && inv.source_attachment_id)
          ? await attQuery.eq("id", inv.source_attachment_id)
          : inv.email_id
            ? await attQuery.eq("email_id", inv.email_id)
            : await attQuery.eq("invoice_id", invoiceId);
        const seenHash = new Set<string>();
        const atts = (attsRaw ?? []).filter((a: any) => { if (!a.file_hash) return true; if (seenHash.has(a.file_hash)) return false; seenHash.add(a.file_hash); return true; }).slice(0, 5);
        const files: { file_name: string; file_data: string }[] = [];
        for (const a of atts ?? []) {
          if ((a.size_bytes ?? 0) > 15 * 1024 * 1024) continue; // 大きすぎるものはスキップ（413対策）
          const { data: blob, error: dlErr } = await db.storage.from("invoice-files").download(a.storage_path);
          if (dlErr || !blob) continue;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let binary = "";
          const chunkSize = 0x8000;
          for (let i = 0; i < bytes.length; i += chunkSize) binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
          files.push({ file_name: (a.file_name || "attachment").slice(0, 255), file_data: btoa(binary) });
        }
        if (files.length) {
          const vRes = await mfFetch("/api/v3/vouchers", accessToken, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ journal_id: journalId, voucher_files: files }),
          });
          const vData = await vRes.json().catch(() => ({}));
          if (vRes.ok) {
            voucherAttached = (vData.voucher_file_ids ?? []).length;
          } else {
            voucherError = vRes.status === 401 || vRes.status === 403
              ? "証憑添付の権限がありません（voucher.writeスコープでの再連携が必要です）"
              : `証憑の添付に失敗しました: ${JSON.stringify(vData)}`;
          }
          await db.from("invoice_audit_logs").insert({
            entity_type: "invoice_email", entity_id: inv.email_id, action: "mf_voucher_attach", actor_type: "human",
            note: voucherError ?? `マネーフォワードへ証憑を${voucherAttached}件添付しました`,
          });
        }
      }

      // 紐付けた本部タスクの工程があれば、呼び出しユーザー自身のJWTで完了させる
      // （hq_task_stepsのRLS/完了トリガーをそのまま経由＝完了者・通知等は既存ロジック任せ）
      let hqStepCompleted = false, hqStepError: string | null = null;
      if (linkedHqStepId) {
        const { error: hqErr } = await uc.from("hq_task_steps")
          .update({ completed_at: new Date().toISOString() })
          .eq("id", linkedHqStepId)
          .is("completed_at", null); // 既に完了済みなら触らない（他の人が先に完了させたケース）
        if (hqErr) { hqStepError = hqErr.message; }
        else { hqStepCompleted = true; }
        await db.from("invoice_audit_logs").insert({
          entity_type: "invoice_email", entity_id: inv.email_id, action: "mf_journal_hq_step_link", actor_type: "human",
          note: hqStepError ? `紐付けタスクの自動完了に失敗: ${hqStepError}` : "紐付けた本部タスクの工程を自動完了しました",
        });
      }
      // 2026-09-04追加：本部タスクevent_type連携の統一監査ログ（invoice_task_events）にも記録する。
      // 完了処理自体は上のuc経由（既存・変更なし）のまま、event_typeベースの監査ログとしての
      // 一貫性のためにここで追記する（invoice_fire_task_event RPCと同じ形の記録を残すだけ）。
      // unique(invoice_id,event_type)違反（同じ請求書への2回目の呼び出し等）が起きても
      // 本来の仕訳登録処理自体は既に成功しているため、ここのエラーは無視してよい
      await db.from("invoice_task_events").insert({
        invoice_id: invoiceId, event_type: "mf_journal_created", hq_task_step_id: linkedHqStepId || null,
        result: !linkedHqStepId ? "skipped_no_mapping" : hqStepCompleted ? "completed" : (hqStepError ? "error" : "skipped_already_completed"),
        detail: hqStepError || null, triggered_by: null,
      });

      return json({ success: true, journal_id: journalId, journal_number: journalNumber, hq_step_completed: hqStepCompleted, hq_step_error: hqStepError, voucher_attached: voucherAttached, voucher_error: voucherError });
    }

    if (action === "create_standalone") {
      // メールに紐付かない請求書（本部タスクから直接アップロードした写真等）の仕訳登録。
      // invoicesテーブルに新規行（email_id=null）を作ってから通常のcreateと同じ流れで登録する。
      // 証憑ファイルはStorage/invoice_attachmentsを経由せず、リクエストのvoucher_filesに
      // 直接base64で埋め込んで渡してもらう（呼び出し元のブラウザで読み込んだファイルをそのまま送る想定）
      // linked_hq_step_id は2026-08-31から任意化（会計タブの「アップロード請求書」は本部タスクと
      // 無関係に単独で使うため）。指定された場合のみ、その工程が見えるか確認したうえで完了させる
      const linkedHqStepId: string | null = body?.linked_hq_step_id || null;
      const vendorName: string = (body?.vendor_name ?? "").trim() || null;
      const transactionDate = body?.transaction_date || todayStr();
      const defaultRemark = (body?.remark ?? "").slice(0, 100);
      const rawBranches: any[] = Array.isArray(body?.branches) ? body.branches : [];
      { const pgr = periodGate(tenantId, transactionDate, body); if (pgr) return pgr; }
      if (linkedHqStepId) {
        // 呼び出し元がこの工程を見れるか（RLS経由で）確認
        const { data: step, error: stepErr } = await uc.from("hq_task_steps").select("id").eq("id", linkedHqStepId).maybeSingle();
        if (stepErr) return json({ error: "確認に失敗しました: " + stepErr.message }, 500);
        if (!step) return json({ error: "対象の工程が見つからないか権限がありません" }, 403);
      }
      // C-8（ラウンド5指示書§6.1・2026-09-01）: 1メールに複数請求書がある場合、2件目以降を
      // このactionで登録できるよう、任意でemail_idを受け取れるようにする（省略時は従来どおりnull=
      // メールに紐付かない単独請求書）。渡された場合は呼び出し元がそのメールを見れるか確認する
      const linkedEmailId: string | null = body?.email_id || null;
      if (linkedEmailId) {
        const { data: em, error: emErr } = await uc.from("invoice_emails").select("id").eq("id", linkedEmailId).maybeSingle();
        if (emErr) return json({ error: "確認に失敗しました: " + emErr.message }, 500);
        if (!em) return json({ error: "対象のメールが見つからないか権限がありません" }, 403);
      }

      const built = buildFlexibleBranches(rawBranches, defaultRemark, vendorName || "", await fetchBsAccountIds(accessToken));
      if (!built.ok) return json({ error: built.error }, 400);
      const { branches, totalDebit: totalAmount } = built;
      const mfBody = { journal: { transaction_date: transactionDate, journal_type: "journal_entry", branches } };

      // 2026-12-12 連打・二重送信の防止: 同じ人が同じ内容(日付・取引先・明細・メール)を短時間にもう一度送ったら断る。
      // 先に印(一意キー)を1回の挿入で取る＝同時に2回来ても1回だけ通る。MFへの登録に失敗したら印を外して、やり直せるようにする
      const dupDb = svc();
      let dupKey: string | null = null;
      try {
        let callerId2 = "";
        try { const { data: au2 } = await uc.auth.getUser((req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "")); callerId2 = au2?.user?.id ?? ""; } catch (_) { /* 空のまま */ }
        const raw = [callerId2, transactionDate, vendorName ?? "", linkedEmailId ?? "", linkedHqStepId ?? "", JSON.stringify(branches)].join("|");
        const hb = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
        dupKey = Array.from(new Uint8Array(hb)).map((b) => b.toString(16).padStart(2, "0")).join("");
        await dupDb.from("mf_standalone_claims").delete().lt("created_at", new Date(Date.now() - 2 * 60 * 1000).toISOString());
        const { error: clErr } = await dupDb.from("mf_standalone_claims").insert({ claim_key: dupKey });
        if (clErr) {
          if ((clErr as any).code === "23505") return json({ error: "同じ内容を直前に登録しました（連続送信を止めました）。登録済みか確認してください。" }, 409);
          dupKey = null; // 印の仕組みの不具合では登録を止めない（今までどおり）
        }
      } catch (_) { dupKey = null; }

      const res = await mfFetch("/api/v3/journals", accessToken, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mfBody),
      });
      const data = await res.json();
      if (!res.ok) {
        const db = svc();
        if (dupKey) await db.from("mf_standalone_claims").delete().eq("claim_key", dupKey);
        await db.from("mf_sync_logs").insert({ action: "journal_create_failed", actor_type: "human", detail: { linked_hq_step_id: linkedHqStepId, response: data } });
        return json({ error: "マネーフォワードへの登録に失敗しました", detail: data }, 502);
      }
      const journalId = data?.id ?? data?.journal?.id ?? null;
      const journalNumber = data?.number ?? data?.journal?.number ?? null;

      const db = svc();
      const debitAccountNames: string[] = Array.isArray(body?.debit_account_names)
        ? body.debit_account_names.filter((x: any) => typeof x === "string" && x)
        : [];
      // 2026-09-15追加: 売上入金（ar_receivables）からの仕訳作成（担当C・ロケットナウPL反映）は
      // このcreate_standaloneをそのまま使う。invoice_id不要でinvoices行の作成とMF登録を一度に
      // 行える既存の仕組みが、ar_receivablesにも欲しかった橋渡しとぴったり合うため。
      // is_receivable_relatedは既存のis_payroll_relatedと同じ「🧾請求書一覧から除外する」フラグ。
      // bodyに無ければ従来どおりfalse（既存の呼び出し元＝アップロード請求書・給与仕訳には影響なし）
      const isReceivableRelated = body?.is_receivable_related === true;
      // 2026-12-22追加: 売上入金の仕訳は法人が空のまま作られていた（約200件）。入金予定表の行（receivable_id）の法人、
      // 無ければ店舗の取引月末時点の法人を請求書に入れる。分からなければ従来どおり空（失敗にはしない）。
      let recvCorpId: string | null = null;
      if (isReceivableRelated && typeof body?.receivable_id === "string" && /^[0-9a-f-]{36}$/i.test(body.receivable_id)) {
        try {
          const { data: ar } = await db.from("ar_receivables").select("corporation_id, store_id, year_month").eq("id", body.receivable_id).maybeSingle();
          recvCorpId = ar?.corporation_id ?? null;
          if (!recvCorpId && ar?.store_id && /^\d{4}-\d{2}$/.test(String(ar.year_month ?? ""))) {
            const [yy, mm] = String(ar.year_month).split("-").map(Number);
            const lastDay = new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10);
            const { data: c } = await db.rpc("store_corporation_on", { p_store: ar.store_id, p_date: lastDay });
            recvCorpId = (typeof c === "string" && c) ? c : null;
          }
        } catch (_e) { recvCorpId = null; }
      }
      const { data: newInv, error: insErr } = await db.from("invoices").insert({
        email_id: linkedEmailId, linked_hq_step_id: linkedHqStepId, vendor_name: vendorName,
        amount: totalAmount, invoice_status: "paid",
        mf_journal_id: journalId, mf_journal_number: journalNumber, mf_journal_created_at: new Date().toISOString(), mf_tenant_id: tenantId,
        ...(debitAccountNames.length ? { mf_debit_accounts: debitAccountNames } : {}),
        ...(isReceivableRelated ? { is_receivable_related: true } : {}),
        ...(recvCorpId ? { corporation_id: recvCorpId } : {}),
      }).select("id").single();
      if (insErr) return json({ error: "マネーフォワードへの登録はできましたが記録の保存に失敗しました: " + insErr.message, journal_id: journalId, journal_number: journalNumber }, 500);
      await db.from("mf_sync_logs").insert({ action: "journal_create", actor_type: "human", detail: { invoice_id: newInv.id, journal_id: journalId, standalone: true } });

      // 証憑（リクエストに直接入っているbase64ファイル。最大5件）
      let voucherAttached = 0, voucherError: string | null = null;
      const inlineFiles: { file_name: string; file_data: string }[] = Array.isArray(body?.voucher_files) ? body.voucher_files.slice(0, 5) : [];
      if (journalId && inlineFiles.length) {
        const vRes = await mfFetch("/api/v3/vouchers", accessToken, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ journal_id: journalId, voucher_files: inlineFiles }),
        });
        const vData = await vRes.json().catch(() => ({}));
        if (vRes.ok) voucherAttached = (vData.voucher_file_ids ?? []).length;
        else voucherError = vRes.status === 401 || vRes.status === 403 ? "証憑添付の権限がありません" : `証憑の添付に失敗しました: ${JSON.stringify(vData)}`;
      }

      // 2026-09-04追加: 上記はマネーフォワード側へ送るだけで、これまでSupabase側
      // （invoice_attachments）には一切保存していなかった。ユーザー報告「アップロード請求書から
      // 入力すると、請求書一覧の処理画面でプレビューが表示されない」に対応するため、同じファイルを
      // invoice-filesバケット＋invoice_attachments（invoice_id紐付け）にも保存する。
      // マネーフォワードへの送信が失敗していてもこちらの保存は独立して試みる（証憑を見返せることの
      // 方が重要なため）
      // 2026-09-05修正：intake_uploadと同じ理由で、エラーを握りつぶさず記録・返すようにした
      const localAttachErrors: { file_name: string; error: string }[] = [];
      for (const f of inlineFiles) {
        try {
          const bytes = Uint8Array.from(atob(f.file_data), (c) => c.charCodeAt(0));
          const ext = (f.file_name.split(".").pop() || "").toLowerCase();
          const mimeType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : (ext === "jpg" || ext === "jpeg") ? "image/jpeg" : undefined;
          const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
          const fileHash = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
          const storagePath = `standalone/${newInv.id}/${crypto.randomUUID()}${(/\.[A-Za-z0-9]{1,10}$/.exec(f.file_name || "") || [""])[0].toLowerCase()}`; // 2026-10-14: 日本語等のファイル名は保存キーに使えない（Invalid key）ため、保存キーは英数字のみ（元のファイル名は invoice_attachments.file_name に残る）
          const { error: upErr } = await db.storage.from("invoice-files").upload(storagePath, bytes, { contentType: mimeType });
          if (upErr) { localAttachErrors.push({ file_name: f.file_name, error: "アップロード失敗: " + upErr.message }); continue; }
          const { error: insAttErr } = await db.from("invoice_attachments").insert({
            invoice_id: newInv.id, file_name: f.file_name, mime_type: mimeType ?? null,
            storage_path: storagePath, file_hash: fileHash, size_bytes: bytes.length,
          });
          if (insAttErr) localAttachErrors.push({ file_name: f.file_name, error: "記録の保存失敗: " + insAttErr.message });
        } catch (e) { localAttachErrors.push({ file_name: f.file_name, error: String((e as Error)?.message ?? e) }); }
      }

      // 紐付けた工程があれば完了させる（呼び出しユーザー自身のJWTで＝completed_byが正しく記録される）。
      // linked_hq_step_idが無い場合（会計タブ単独のアップロード請求書）は何もしない
      let hqStepCompleted = false, hqErr: { message: string } | null = null;
      if (linkedHqStepId) {
        const { error } = await uc.from("hq_task_steps")
          .update({ completed_at: new Date().toISOString() })
          .eq("id", linkedHqStepId)
          .is("completed_at", null);
        hqErr = error; hqStepCompleted = !error;
      }

      return json({ success: true, invoice_id: newInv.id, journal_id: journalId, journal_number: journalNumber, hq_step_completed: hqStepCompleted, hq_step_error: hqErr?.message ?? null, voucher_attached: voucherAttached, voucher_error: voucherError, attach_errors: localAttachErrors });
    }

    if (action === "intake_upload") {
      // 2026-09-04新規：「共通請求書詳細への完全統合」指示書STEP対応。
      // アップロード請求書タブは、この指示書により「会計登録できる入口」から「取込専用」に
      // 変更された（会計・仕訳の登録は共通invoice詳細＝createアクションのみで行う）。
      // ここではinvoices行の作成と証憑ファイルの保存だけを行い、マネーフォワードへは一切
      // 何も送信しない（create_standaloneと違い、journalsへのPOSTが無い）。
      // 【注意】create_standaloneアクション自体は削除していない＝給与仕訳
      // （payrollPreviewSubmit）が「登録済みの給与データから、確認済みの仕訳をその場で登録する」
      // 目的で今も使っている。あちらは請求書の取込ではないためこの指示書のスコープ外
      const vendorName: string = (body?.vendor_name ?? "").trim() || null;
      const invoiceNumber: string = (body?.invoice_number ?? "").trim() || null;
      const amount = body?.amount != null && body.amount !== "" ? Number(body.amount) : null;
      const dueDate: string | null = body?.due_date || null;
      const corporationId: string | null = body?.corporation_id || null;
      const storeId: string | null = body?.store_id || null;
      const inlineFiles: { file_name: string; file_data: string }[] = Array.isArray(body?.voucher_files) ? body.voucher_files.slice(0, 5) : [];
      if (!inlineFiles.length) return json({ error: "証憑ファイルを1件以上選択してください" }, 400);

      const db = svc();
      const { data: newInv, error: insErr } = await db.from("invoices").insert({
        email_id: null, vendor_name: vendorName, invoice_number: invoiceNumber, amount, due_date: dueDate,
        corporation_id: corporationId, store_id: storeId, invoice_status: "draft", intake_source: "manual",
      }).select("id").single();
      if (insErr) return json({ error: "請求書の作成に失敗しました: " + insErr.message }, 500);
      // 2026-09-04追加：対象店舗の複数選択対応（invoice_storesが正データ）。取込時に1店舗
      // 指定された場合はinvoice_storesにも同じ内容を反映しておく（後から共通詳細で複数店舗へ
      // 変更する場合はinvoice_set_stores RPCがstore_idごと正しく更新する）
      if (storeId) {
        await db.from("invoice_stores").insert({ invoice_id: newInv.id, store_id: storeId }).then(() => {}, () => {});
      }

      // 2026-09-05修正：ユーザー報告「アップロード請求書のPDFプレビューが出ない（証憑
      // プレビュー・0ファイル）」に対応。従来はここで失敗しても例外を握りつぶすだけで、
      // 実際に何が失敗したのか呼び出し元（フロント・このログ）のどちらからも一切分からない
      // 状態だった（実データを確認したところ実際に files_attached:0 のまま保存されている
      // ケースがあった）。1件ずつ実際のエラー内容を記録・返すようにし、次に同じ不具合が
      // 起きたときに原因を特定できるようにした
      let attached = 0;
      const attachErrors: { file_name: string; error: string }[] = [];
      for (const f of inlineFiles) {
        try {
          const bytes = Uint8Array.from(atob(f.file_data), (c) => c.charCodeAt(0));
          const ext = (f.file_name.split(".").pop() || "").toLowerCase();
          const mimeType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : (ext === "jpg" || ext === "jpeg") ? "image/jpeg" : undefined;
          const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
          const fileHash = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
          const storagePath = `standalone/${newInv.id}/${crypto.randomUUID()}${(/\.[A-Za-z0-9]{1,10}$/.exec(f.file_name || "") || [""])[0].toLowerCase()}`; // 2026-10-14: 日本語等のファイル名は保存キーに使えない（Invalid key）ため、保存キーは英数字のみ（元のファイル名は invoice_attachments.file_name に残る）
          const { error: upErr } = await db.storage.from("invoice-files").upload(storagePath, bytes, { contentType: mimeType });
          if (upErr) { attachErrors.push({ file_name: f.file_name, error: "アップロード失敗: " + upErr.message }); continue; }
          const { error: insAttErr } = await db.from("invoice_attachments").insert({
            invoice_id: newInv.id, file_name: f.file_name, mime_type: mimeType ?? null,
            storage_path: storagePath, file_hash: fileHash, size_bytes: bytes.length,
          });
          if (insAttErr) { attachErrors.push({ file_name: f.file_name, error: "記録の保存失敗: " + insAttErr.message }); continue; }
          attached++;
        } catch (e) { attachErrors.push({ file_name: f.file_name, error: String((e as Error)?.message ?? e) }); }
      }
      await db.from("mf_sync_logs").insert({ action: "invoice_intake_upload", actor_type: "human", detail: { invoice_id: newInv.id, files_attached: attached, attach_errors: attachErrors } });

      // 2026-12-10: ダウンロードリンク式の請求書メール（添付なし）は、PDFをダウンロードして請求書タブからアップロードしても、メールが「未処理」のまま残っていた。
      // メール本文にPDFのファイル名が書かれているので、ファイル名が本文にある未処理メールが「ちょうど1通」のときだけ、そのメールに請求書をひも付けて「自動処理済み」にする
      let linkedMailId: string | null = null;
      try {
        if (attached > 0) {
          const since = new Date(Date.now() - 45 * 86400e3).toISOString();
          for (const f of inlineFiles) {
            const stem = String(f.file_name || "").replace(/\.[A-Za-z0-9]{1,5}$/, "");
            if (stem.length < 16) continue;   // 短い名前（image.pdf等）は他のメールと間違えやすいので使わない
            const pat = "%" + stem.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
            const { data: ms } = await db.from("invoice_emails").select("id").gte("received_at", since).in("mail_status", ["unread", "read"]).ilike("body_text", pat).limit(2);
            if (ms?.length === 1) { linkedMailId = ms[0].id as string; break; }
          }
          if (linkedMailId) {
            const nowIso = new Date().toISOString();
            const { error: linkErr } = await db.from("invoices").update({ email_id: linkedMailId, updated_at: nowIso }).eq("id", newInv.id).is("email_id", null);
            if (linkErr) { linkedMailId = null; throw new Error(linkErr.message); }   // ひも付けできなければメールは触らない
            await db.from("invoice_emails").update({
              auto_invoice_at: nowIso, auto_invoice_note: "アップロードした請求書をメールにひも付け（本文のファイル名が一致）",
              mail_status: "completed", completed_at: nowIso, completion_note: "自動処理: ダウンロードしたPDFのアップロードで請求書を作成（続きは「請求書」タブで対応）",
            }).eq("id", linkedMailId).in("mail_status", ["unread", "read"]);
            await db.from("invoice_audit_logs").insert({ entity_type: "invoice_email", entity_id: linkedMailId, action: "auto_invoice_created", actor_type: "ai",
              note: "アップロードされたPDFのファイル名がこのメールの本文と一致したため、請求書をひも付けて自動処理済みにしました", new_value: { invoice_id: newInv.id } }).then(() => {}, () => {});
          }
        }
      } catch (e) { console.error("メールへのひも付けに失敗: " + String((e as Error)?.message ?? e)); }

      return json({ success: true, invoice_id: newInv.id, files_attached: attached, attach_errors: attachErrors, linked_email_id: linkedMailId });
    }

    // 2026-10-17（TK-216④）: 既存の請求書に証憑ファイルを追加する。例: プレコフーズは本請求書がインボイスではなく納品書がインボイスのため、納品書を証憑に付ける
    // （MFへの仕訳登録時に、その請求書の全添付が証憑としてMFへ添付される）。kind=delivery_note は取引先の方針（必要な証憑）の判定に使う
    if (action === "add_attachment") {
      const invId: string = body?.invoice_id; const f = body?.voucher_file;
      const kind: string = body?.kind === "delivery_note" ? "delivery_note" : "invoice";
      if (!invId || !f?.file_data || !f?.file_name) return json({ error: "請求書とファイルを指定してください" }, 400);
      const db = svc();
      const { data: inv0 } = await db.from("invoices").select("id, mf_journal_id").eq("id", invId).maybeSingle();
      if (!inv0) return json({ error: "請求書が見つかりません" }, 404);
      const bytes = Uint8Array.from(atob(f.file_data), (c) => c.charCodeAt(0));
      if (bytes.length > 15 * 1024 * 1024) return json({ error: "ファイルが大きすぎます（15MBまで）" }, 413);
      const ext = (String(f.file_name).split(".").pop() || "").toLowerCase();
      const mimeType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : (ext === "jpg" || ext === "jpeg") ? "image/jpeg" : undefined;
      const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
      const fileHash = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
      const { data: dup } = await db.from("invoice_attachments").select("id").eq("invoice_id", invId).eq("file_hash", fileHash).limit(1);
      if (dup?.length) return json({ success: true, duplicate: true, message: "同じファイルが既に添付されています" });
      const storagePath = `standalone/${invId}/${crypto.randomUUID()}${(/\.[A-Za-z0-9]{1,10}$/.exec(String(f.file_name)) || [""])[0].toLowerCase()}`;
      const { error: upErr } = await db.storage.from("invoice-files").upload(storagePath, bytes, { contentType: mimeType });
      if (upErr) return json({ error: "アップロードに失敗しました: " + upErr.message }, 500);
      const { error: insErr } = await db.from("invoice_attachments").insert({ invoice_id: invId, file_name: f.file_name, mime_type: mimeType ?? null, storage_path: storagePath, file_hash: fileHash, size_bytes: bytes.length, attachment_kind: kind });
      if (insErr) return json({ error: "添付の記録に失敗しました: " + insErr.message }, 500);
      await db.from("mf_sync_logs").insert({ action: "invoice_add_attachment", actor_type: "human", detail: { invoice_id: invId, kind, file_name: f.file_name } });
      return json({ success: true, already_registered: !!inv0.mf_journal_id, message: inv0.mf_journal_id ? "この請求書はMF登録済みのため、MFの証憑には付きません（管理システム上の添付だけ追加しました）" : undefined });
    }

    return json({ error: "不明なactionです" }, 400);
  } catch (e) {
    return json({ error: "予期しないエラー: " + String(e) }, 500);
  }
});
