// 売上入金メール（不動産の送金明細書）の自動処理（担当C・2026-10-14）
//
// 自動分類で auto_category='sales_deposit'（売上入金）と判定され、PDFが添付されたメールを読み取り、
// 「仕訳の下書き」まで作って承認待ち（invoices.current_stage='ready_for_approval'）に並べる。MFには、人が承認するまで何も登録しない。
//
// 流れ: ①添付のPDF（送金明細書）をAIで読み取り（物件名・対象月・送金日・収入の明細（入居者×税区分）・支出（管理委託料）・送金額）
//       ②物件ごとの仕訳の型（receivable_property_rules）を探す
//       ③仕訳の下書き: 借方=売掛金（送金額）＋支払手数料（管理委託料）／貸方=売上高（入居者×税区分ごと）。部門=物件、税区分=課税売上10%／対象外
//       ④検算（収入−支出=送金額・貸借一致・取引先・法人・重複・PDF）→ 通れば承認待ち、通らなければ理由つきで止める（要対応）
// 売上は毎日の売上でPLに反映済みのため、PLへの反映は行わない（承認画面の「PLにも反映」は店舗が無いので何も起きない）。
//
// 認証: invoice-intake と同じ共有シークレット（app_secrets.invoice_intake_secret）。
// 入力(JSON): { secret, email_id } … 1通を処理（invoice-intakeが分類直後に呼ぶ）
//             { action:"process_upload", invoice_id } … 画面からアップロードした売上の書類（ログインユーザー。upload.ts）
//             { secret, action:"scan", since?:ISO, limit?:number } … sales_deposit かつ未処理のメールをまとめて処理（既定=直近7日）
import { createClient } from "npm:@supabase/supabase-js@2";
import { extractZipAttachment } from "../_shared/zip-extract.ts";
import { processSalesUpload } from "./upload.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const norm = (s: unknown) => String(s ?? "").normalize("NFKC").replace(/\s+/g, "").toLowerCase();
const normCompany = (s: unknown) =>
  norm(s).replace(/株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(合\)|\(同\)|㈱|㈲|㈳/g, "").replace(/[()（）・\-ー]/g, "");

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""; const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

const num = { type: ["number", "null"] };
const str = { type: ["string", "null"] };
const money = { type: "object", properties: { net: num, tax: num, gross: num }, description: "税抜・消費税・税込（円・整数。書かれていない欄はnull）" };
const TOOL = {
  name: "extract_remittance_statement",
  description: "「送金明細書」（不動産の管理会社から送られる、賃料などの収入と管理委託料などの支出、送金額の明細）または「業務委託精算書」（施設の運営会社から送られる、入金項目・経費項目・業務委託費支払金額の精算書）を読み取って返す。複数ページあるPDFでは、最初の送金明細書／業務委託精算書だけを読む（同じPDFの中の御請求書・立替経費の請求書・立替経費の明細書は読まない）。書かれていない項目はnull。推測で埋めない。",
  input_schema: {
    type: "object",
    properties: {
      property_name: { ...str, description: "物件名または対象施設（「物件名 マンタビル」→マンタビル／「対象施設：龍馬池袋」→龍馬池袋）" },
      target_month: { ...str, description: "対象月 YYYY-MM（「対象月 2026年09月度」→2026-09。「08月集金分」などの括弧書きは無視）" },
      remit_date: { ...str, description: "送金予定日（精算書なら精算日）YYYY-MM-DD（無ければ作成日）" },
      sender: { ...str, description: "送金者（管理業者）／精算書の発行元の会社名" },
      income_items: {
        type: "array",
        description: "収入の明細（精算書なら入金項目）。入居者（賃借人）／入金元ごとの行だけを入れる（「収入内訳」「小計」の合計欄は入れない）。金額が「—」「0」の行は入れない。同じ入居者の賃貸料・管理費・水道料などは行ごとに別々に入れる。精算書で税抜金額しか書かれていない行は net だけ入れる。",
        items: {
          type: "object",
          properties: {
            tenant: { ...str, description: "入金元（賃借人）。部屋番号・階があれば含める 例: 1号室 合同会社グレースペック" },
            item: { ...str, description: "項目 例: 賃貸料／管理費／水道料" },
            period_month: { ...str, description: "該当月 YYYY-MM（未入金分なら前月になる）" },
            tax_class: { type: ["string", "null"], enum: ["taxable_10", "taxable_8", "exempt", null], description: "10%課税=taxable_10／8%=taxable_8／非課税=exempt" },
            net: num, tax: num, gross: num,
            note: { ...str, description: "備考（未入金分 等）" },
          },
        },
      },
      income_total: { ...money, description: "収入合計" },
      expense_items: {
        type: "array", description: "支出の明細（管理委託料など）。金額が「—」の行は入れない",
        items: { type: "object", properties: { payee: str, item: str, tax_class: { type: ["string", "null"], enum: ["taxable_10", "taxable_8", "exempt", null] }, net: num, tax: num, gross: num, note: str } },
      },
      expense_total: { ...money, description: "支出合計" },
      remit_total: { ...money, description: "送金額（収入合計−支出合計）／精算書なら「業務委託費支払金額」" },
    },
    required: ["income_items", "income_total", "expense_items", "expense_total", "remit_total"],
  },
};

const SEISAN_TOOL = {
  name: "extract_seisan_statement",
  description: "「業務委託精算書」（精算ダッシュボードが自動発行する、店舗ごとの月次の精算書。発行元=株式会社N-style、宛先=有限会社トーホーエージェンシー）の見出しの数字を読み取って返す。書かれていない項目はnull。推測で埋めない。",
  input_schema: {
    type: "object",
    properties: {
      store_name: { ...str, description: "店舗名（タイトル下の「新横浜　黒霧屋　2026年8月分」→新横浜　黒霧屋）" },
      target_month: { ...str, description: "対象月 YYYY-MM（「2026年8月分」→2026-08）" },
      issue_date: { ...str, description: "発行日 YYYY-MM-DD" },
      addressee: { ...str, description: "宛先（御中の前）" },
      issuer: { ...str, description: "発行元の会社名" },
      fee_net: { ...num, description: "業務委託費（税抜）（円）" },
      tax: { ...num, description: "消費税（円）" },
      total_gross: { ...num, description: "振込金額（税込）（円）" },
    },
    required: ["store_name", "target_month", "fee_net", "tax", "total_gross"],
  },
};

async function resolveVendor(db: any, name: string): Promise<{ id: string; name: string; corp: string | null } | null> {
  const n = normCompany(name); if (!n) return null;
  const { data: vendors } = await db.from("vendors").select("id, name, name_aliases, default_corporation_id").eq("is_active", true);
  const hit = (vendors ?? []).filter((v: any) => normCompany(v.name) === n || (v.name_aliases ?? []).some((a: string) => normCompany(a) === n));
  if (!hit.length) return null;
  return { id: hit[0].id, name: hit[0].name, corp: hit[0].default_corporation_id ?? null };
}

async function logAudit(db: any, emailId: string, action: string, note: string, newValue?: unknown) {
  await db.from("invoice_audit_logs").insert({ entity_type: "invoice_email", entity_id: emailId, action, actor_type: "ai", note, new_value: newValue ?? null });
}
async function markSkipped(db: any, emailId: string, reason: string) {
  await db.from("invoice_emails").update({ auto_invoice_at: new Date().toISOString(), auto_invoice_note: "作成なし: " + reason }).eq("id", emailId);
  return { email_id: emailId, status: "skipped", reason };
}

const TAX_RATE: Record<string, number> = { taxable_10: 10, taxable_8: 8, exempt: 0 };
const fillTpl = (tpl: string | null | undefined, def: string, vars: Record<string, string>) => String(tpl || def).replace(/\{(\w+)\}/g, (_m, k) => vars[k] ?? "").replace(/\s+$/g, "");
const toInt = (v: unknown) => (v != null && Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
const monthEnd = (ym: string) => { const [y, m] = ym.split("-").map(Number); return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`; };


// 運営会社の切り替え（例: 黒霧屋 新横浜 2026-11〜 トーホー→LiveGate）。型（seisan_statement_rules）の period_overrides = [{from:"YYYY-MM", exp_payee_vendor?, exp_payable_sub?, sales_enabled?:false}]。
// 売上側の上書き（sales_tenant・sales_corporation_id・sales_department・sales_receivable_account/sub・sales_revenue_account/sub・sales_customer_vendor・sales_remark_tpl）も同じ形で重ねる。
// 対象月以前で一番新しい1件を重ねる。発行の入口（seisanIssued）とメールの入口（buildSeisan）の両方で必ずこの関数を通す（同じ取引先＝同じ重複の鍵になり、二重に作られない）。
const SALES_OV_KEYS = ["sales_tenant", "sales_corporation_id", "sales_department", "sales_receivable_sub", "sales_revenue_account", "sales_revenue_sub", "sales_customer_vendor", "sales_receivable_account", "sales_remark_tpl", "sales_store_id"];
const SALES_OV_REQUIRED = SALES_OV_KEYS.filter((k) => k !== "sales_remark_tpl" && k !== "sales_store_id");
const hasPeriodOverrides = (rule: any) => Array.isArray(rule?.period_overrides) && rule.period_overrides.length > 0;
function applyRulePeriod(rule0: any, ym: string | null): any {
  if (!rule0 || !ym || !hasPeriodOverrides(rule0)) return rule0;
  const ov = rule0.period_overrides.filter((o: any) => /^\d{4}-\d{2}$/.test(String(o?.from ?? "")) && String(o.from) <= ym).sort((a: any, b: any) => String(b.from).localeCompare(String(a.from)))[0];
  if (!ov) return rule0;
  const out: any = { ...rule0,
    ...(ov.exp_payee_vendor ? { exp_payee_vendor: ov.exp_payee_vendor } : {}),
    ...(ov.exp_payable_sub != null ? { exp_payable_sub: ov.exp_payable_sub } : {}),
    ...(ov.sales_enabled === false ? { sales_enabled: false, _sales_off_by_period: true } : {}) };
  // 2026-12-21: 売上側（会社・tenant・部門・科目・取引先）の上書きは、period_overrides の中の入れ子 "sales_override":{…} に置く。
  // sales_enabled:false は残したままにする（前の版のコードは sales_enabled だけを見るので、型だけ先に入っても・コードだけ戻しても、何も作らない＝トーホーにも作られない）。
  // 新しいコードは、sales_override があり必須8項目がそろうときだけ売上を作る。足りなければ作らず要確認（トーホーの値を黙って使わない）。
  const so = ov.sales_override;
  if (so && typeof so === "object") {
    const missing = SALES_OV_REQUIRED.filter((k) => so[k] == null || String(so[k]).trim() === "");
    if (missing.length) return { ...out, sales_enabled: false, _sales_override_incomplete: missing };
    for (const k of SALES_OV_KEYS) if (so[k] != null && String(so[k]) !== "") out[k] = so[k];
    out.sales_enabled = true; out._sales_overridden = true; out._sales_off_by_period = false;
  }
  return out;
}

// ---- 業務委託精算書（N-Style→トーホー）: 1通から2つの仕訳の下書き（トーホー=売上／N-Style=支払）を作る（2026-10-15）----
async function buildSeisan(db: any, email: any, att: any, ex: any, firstEmailRow: boolean): Promise<{ ids: string[]; note: string }> {
  const total = toInt(ex.total_gross), feeNet = toInt(ex.fee_net), tax = toInt(ex.tax);
  const ym = /^\d{4}-\d{2}$/.test(String(ex.target_month ?? "")) ? String(ex.target_month) : null;
  const store = norm(ex.store_name);
  const { data: rules } = await db.from("seisan_statement_rules").select("*").eq("is_active", true);
  const rule0 = (rules ?? []).find((r: any) => (r.store_patterns ?? []).some((p: string) => store.includes(norm(p))));
  // 運営会社が切り替わる店で、対象月が読み取れないときは、推測せず作らない（要確認として記録だけ残す）
  if (rule0 && hasPeriodOverrides(rule0) && !ym) return { ids: [], note: "要確認: 対象月が読み取れず、運営会社が切り替わる店のため、自動では作りませんでした" };
  const rule = applyRulePeriod(rule0, ym);
  const mo = ym ? `${Number(ym.slice(5, 7))}月` : "";
  const date = ym ? monthEnd(ym) : String(email.received_at ?? "").slice(0, 10);
  const nowIso = new Date().toISOString();

  const baseChecks = (checks: any[], problems: string[]) => {
    const ck = (key: string, label: string, status: "ok" | "warn" | "ng" | "na", detail?: string) => { checks.push({ key, label, status, ...(detail ? { detail } : {}) }); if (status === "ng") problems.push(detail ? `${label}（${detail}）` : label); };
    ck("read", "精算書の読み取り", total != null && feeNet != null && tax != null && ym ? "ok" : "ng", total != null && feeNet != null && tax != null && ym ? undefined : "金額または対象月を読み取れませんでした");
    if (total != null && feeNet != null && tax != null) ck("sum", "業務委託費（税抜）＋消費税＝振込金額", feeNet + tax === total ? "ok" : "ng", feeNet + tax === total ? undefined : `${feeNet}+${tax}≠${total}`);
    ck("rule", "店舗の仕訳の型がある", rule ? "ok" : "ng", rule ? String(rule.store_label ?? "") : `店舗「${ex.store_name ?? "不明"}」の仕訳の型が未登録です`);
    ck("pdf", "精算書のPDFが添付されている", "ok");
    return ck;
  };

  const ids: string[] = [];
  const specs = rule && total != null ? [
    { side: "sales", tenant: rule.sales_tenant, corp: rule.sales_corporation_id, vendor: rule.sales_customer_vendor },
    { side: "expense", tenant: rule.exp_tenant, corp: rule.exp_corporation_id, vendor: rule.exp_payee_vendor },
  ] : [{ side: "sales", tenant: "default", corp: null, vendor: "株式会社N-Style" }, { side: "expense", tenant: "nstyle", corp: null, vendor: "有限会社トーホーエージェンシー" }];
  const notes: string[] = [];
  let emailRowUsed = !firstEmailRow;
  const corpNameOf = async (id: any): Promise<string> => { if (!id) return ""; const { data: c } = await db.from("corporations").select("name").eq("id", id).maybeSingle(); return String(c?.name ?? ""); };
  const salesCorpName = await corpNameOf(rule?.sales_corporation_id);
  const salesLabelOf = (_corp: any) => `${salesCorpName || "売上側"}売上`;   // メモの「トーホー売上」を会社名で出す（トーホーのときは従来どおり「トーホー売上」）
  if (rule?._sales_override_incomplete) notes.push(`要確認: この月の売上側の上書きに必須の項目が足りないため、売上の下書きは作りませんでした（不足: ${rule._sales_override_incomplete.join("・")}）`);
  else if (rule?._sales_off_by_period) notes.push("トーホー売上は作らない（この月から運営会社が変わったため。新しい運営会社側の売上は、経理の答えが出るまで作らない）");
  // 売上側（トーホー）の型が未確認の店舗は、売上の下書きを作らない（sales_enabled=false）
  for (const sp of specs.filter((x) => !(rule && rule.sales_enabled === false && x.side === "sales"))) {
    const problems: string[] = []; const checks: any[] = []; const warnings: string[] = [];
    const ck = baseChecks(checks, problems);
    const v = await resolveVendor(db, sp.vendor);
    ck("vendor", "取引先が確定", v ? "ok" : "ng", v ? undefined : `「${sp.vendor}」が取引先マスタにありません`);
    ck("corporation", "法人が確定", sp.corp ? "ok" : "ng");
    const debitLines: any[] = []; const creditLines: any[] = []; let credit: any = null;
    if (rule && total != null) {
      if (sp.side === "sales") {
        { const sl = salesJournalLines(rule, mo, total); debitLines.push(...sl.debitLines); creditLines.push(...sl.creditLines); }   // 発行の経路（seisanIssuedSales）と同じ関数で組み立てる（中身は2026-12-22以前と同じ）
      } else {
        debitLines.push({ line_no: 1, store_id: null, store_name: null, remark: fillTpl(rule.exp_remark_tpl, "{mo}", { mo }),
          debit: { account: rule.exp_account, sub_account: rule.exp_sub, department: rule.exp_department, tax: { kind: "purchase", rate: 10 }, amount: total, net_amount: feeNet ?? total }, rule: { source: "ledger", version: 1 } });
        credit = { account: rule.exp_payable_account, sub_account: rule.exp_payable_sub, amount: total };
      }
    }
    // 重複（同じ店舗×対象月×側）。同額なら作らない（再送信）。金額が違えば要確認として作る
    const bizKey = v && rule && ym ? `${v.id}|seisan:${norm(rule.store_label)}|${ym}|${sp.side}` : null;
    let skipSame = false;
    if (bizKey) {
      const { data: dup } = await db.from("invoices").select("id, amount").eq("biz_key", bizKey).neq("invoice_status", "cancelled").limit(1);
      if (dup?.length) {
        if (Number(dup[0].amount) === total) skipSame = true;
        else ck("duplicate", "重複なし", "ng", `同じ対象月の精算書が既にあり、金額が違います（既存${dup[0].amount}円→今回${total}円。再送信で修正された可能性）`);
      } else ck("duplicate", "重複なし", "ok");
    } else ck("duplicate", "重複なし", "na");
    if (skipSame) {
      // 精算書の発行時に作った下書き（PDFなし）があれば、このメールのPDFを付ける
      if (sp.side === "expense" && bizKey) { const { data: ex2 } = await db.from("invoices").select("id, source_attachment_id").eq("biz_key", bizKey).neq("invoice_status", "cancelled").limit(1);
        if (ex2?.[0] && !ex2[0].source_attachment_id) await db.from("invoices").update({ attachment_id: att.id, source_attachment_id: att.id }).eq("id", ex2[0].id); }
      notes.push(`${sp.side === "sales" ? salesLabelOf(sp.corp) : "N-Style支払"}: 同額の精算書が既にあるため作成せず（発行時または再送信）`); continue; }

    const debitTotal = debitLines.reduce((t, d) => t + d.debit.amount, 0), creditTotal = creditLines.reduce((t, c) => t + c.amount, 0) + (credit?.amount ?? 0);
    ck("balance", "仕訳の借方＝貸方", debitLines.length && debitTotal === creditTotal ? "ok" : "ng", debitLines.length ? (debitTotal === creditTotal ? undefined : `借方${debitTotal}／貸方${creditTotal}`) : "仕訳を作れませんでした");
    const draft = {
      version: 1, kind: sp.side === "sales" ? "sales_deposit" : "seisan_expense", status: problems.length ? "needs_review" : "ok", tenant_id: sp.tenant, corporation_id: sp.corp,
      transaction_date: date, remark: debitLines[0]?.remark ?? "", debit_lines: debitLines, credit, credit_lines: creditLines,
      totals: { debit: debitTotal, credit: creditTotal, invoice_total: total }, adjustments: [], problems, warnings, created_at: nowIso,
    };
    const stage = problems.length ? "journal_draft" : "ready_for_approval";
    const row: Record<string, unknown> = {
      email_id: emailRowUsed ? null : email.id, attachment_id: att.id, source_attachment_id: att.id, source_message_id: email.gmail_message_id ?? null, received_at: email.received_at ?? null,
      vendor_name: v?.name ?? sp.vendor, vendor_id: v?.id ?? null, corporation_id: sp.corp, amount: total, due_date: date,
      target_year_month: ym ? `${ym}-01` : null, invoice_status: "draft", intake_source: "email_auto", biz_key: problems.some((p) => p.startsWith("重複")) ? null : bizKey,
      journal_draft: draft, journal_draft_at: nowIso, current_stage: stage, blocked_reason: problems.length ? problems.join("／") : null,
      stage_updated_at: nowIso, checks: { checks, routes: [], checked_at: nowIso }, auto_ocr: ex, auto_mode: "auto",
    };
    const { data: ins, error } = await db.from("invoices").insert(row).select("id").maybeSingle();
    if (error) { notes.push(`${sp.side}: 作成に失敗（${error.message.slice(0, 80)}）`); continue; }
    emailRowUsed = true; ids.push(ins!.id as string);
    await logAudit(db, email.id, "auto_invoice_created", `業務委託精算書を自動で下書き作成（${sp.side === "sales" ? salesLabelOf(sp.corp) : "N-Style=支払"}／店舗=${ex.store_name ?? "不明"}／対象月=${ym ?? "不明"}／${total ?? "不明"}円）→ ${stage === "ready_for_approval" ? "承認待ち" : "要確認: " + problems.join("／")}`, { invoice_id: ins!.id, stage });
    notes.push(`${sp.side === "sales" ? salesLabelOf(sp.corp) : "N-Style支払"}: ${stage === "ready_for_approval" ? "承認待ち" : "要確認で止めた"}`);
  }
  return { ids, note: notes.join("／") || "作成なし" };
}


// ---- 精算書の発行時（精算ダッシュボードから）: N-Style側の仕訳（運営委託費／未払金）の下書きを作り、承認待ちへ（2026-10-15）----
// 呼び出し: 精算ダッシュボード(GAS) sd_issueAndSend が「発行・送信」の直後に、PL_SYNC_TOKEN（サーバー間の共有トークン）つきで呼ぶ。
// {action:"seisan_issued", token, store, month:"YYYY-MM", transfer(税込), transfer_ex(税抜), tax, resend?, pdf?:{file_name, base64}}
// 同じ店舗×対象月の下書きが既にあれば: 同額→作らない（PDFが無ければ付ける）／金額違い＆未登録→その下書きを新しい内容に更新（再発行）／金額違い＆MF登録済み→要確認として新しい下書き
// 2026-11-26: 精算ダッシュボードを Supabase へ移行（関数名と戻り値は同じ）
const SEISAN_API_URL = "https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/seisan-api";
async function seisanIssuedExpense(db: any, b: any) {
  const store = String(b.store ?? ""); const ym = /^\d{4}-\d{2}$/.test(String(b.month ?? "")) ? String(b.month) : null;
  const total = toInt(b.transfer), feeNet = toInt(b.transfer_ex), tax = toInt(b.tax);
  if (!store || !ym || total == null || total <= 0) return { status: "skipped", reason: "店舗・対象月・金額が不正です" };
  const { data: rules } = await db.from("seisan_statement_rules").select("*").eq("is_active", true);
  const rule0 = (rules ?? []).find((r: any) => (r.store_patterns ?? []).some((p: string) => norm(store).includes(norm(p))));
  if (!rule0) return { status: "skipped", reason: `店舗「${store}」の仕訳の型が未登録です（seisan_statement_rules）` };
  const rule = applyRulePeriod(rule0, ym);
  const mo = `${Number(ym.slice(5, 7))}月`;
  const date = monthEnd(ym); const nowIso = new Date().toISOString();
  // 2026-11-20: 支払期日は仕訳日（対象月末）とは別。月末を過ぎてから精算書を発行した場合は、発行した月の末日にする（作った瞬間に期日超過になるのを防ぐ）
  const payDue_ = (d: string): string => { const t = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); if (d >= t) return d; const [yy, mm] = t.split("-").map(Number); return new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10); };
  const v = await resolveVendor(db, rule.exp_payee_vendor);
  const problems: string[] = []; const checks: any[] = [];
  const ck = (key: string, label: string, status: "ok" | "warn" | "ng" | "na", detail?: string) => { checks.push({ key, label, status, ...(detail ? { detail } : {}) }); if (status === "ng") problems.push(detail ? `${label}（${detail}）` : label); };
  ck("source", "精算書の発行（確定）から作成", "ok");
  if (feeNet != null && tax != null) ck("sum", "業務委託費（税抜）＋消費税＝振込金額", feeNet + tax === total ? "ok" : "ng", feeNet + tax === total ? undefined : `${feeNet}+${tax}≠${total}`);
  ck("rule", "店舗の仕訳の型がある", "ok", String(rule.store_label ?? ""));
  ck("vendor", "取引先が確定", v ? "ok" : "ng", v ? undefined : `「${rule.exp_payee_vendor}」が取引先マスタにありません`);
  ck("corporation", "法人が確定", rule.exp_corporation_id ? "ok" : "ng");
  const remark = fillTpl(rule.exp_remark_tpl, "{mo}", { mo });
  let debitLines: any[] = [{ line_no: 1, store_id: null, store_name: null, seisan_store: rule.store_label, remark,
    debit: { account: rule.exp_account, sub_account: rule.exp_sub, department: rule.exp_department, tax: { kind: "purchase", rate: 10 }, amount: total, net_amount: feeNet ?? total }, rule: { source: "ledger", version: 1 } }];
  let credit = { account: rule.exp_payable_account, sub_account: rule.exp_payable_sub, amount: total };
  ck("balance", "仕訳の借方＝貸方", "ok");
  // 2026-10-19: 同じ支払先・同じMF事業者に複数店舗の型がある法人（Mostfun=じんべぇ新横浜/川崎・エース本厚木）は、店舗ごとではなく法人で1件の請求書・1本の仕訳にまとめる（借方=店舗ごとの行／貸方=合計1行）
  const grouped = (rules ?? []).filter((r: any) => r.exp_payee_vendor === rule.exp_payee_vendor && r.exp_tenant === rule.exp_tenant).length > 1;
  const bizKey = v ? (grouped ? `${v.id}|seisan:grp:${norm(rule.exp_payee_vendor)}|${ym}|expense` : `${v.id}|seisan:${norm(rule.store_label)}|${ym}|expense`) : null;

  // 既存の下書き
  let existing: any = null;
  if (bizKey) { const { data: ex } = await db.from("invoices").select("id, amount, mf_journal_id, mf_journal_number, source_attachment_id, invoice_status, journal_draft").eq("biz_key", bizKey).neq("invoice_status", "cancelled").limit(1); existing = ex?.[0] ?? null; }
  // 2026-11-28: 2026-08 以前の精算分は運営委託費を手作業で登録済み（biz_key が無く既存と判定できない）。再送しても下書きを作らない
  if (!existing && ym < "2026-09") return { status: "skipped", reason: "2026-08 以前の精算分は手作業で登録済みのため、下書きは作りません" };
  // 同じ支払先・対象月・金額の手作業登録（MF登録済み）があれば作らない
  if (!existing && !grouped && v) {
    const { data: manual } = await db.from("invoices").select("id").is("biz_key", null).eq("vendor_id", v.id).eq("amount", total).eq("target_year_month", `${ym}-01`)
      .not("mf_journal_id", "is", null).neq("invoice_status", "cancelled").limit(1);
    if (manual?.[0]) return { status: "duplicate", invoice_id: manual[0].id, reason: "同じ支払先・対象月・金額の登録済み請求書があります" };
  }
  const attachPdf = async (invoiceId: string): Promise<string | null> => {
    const pdf = b.pdf; if (!pdf?.base64) return null;
    const bytes = Uint8Array.from(atob(String(pdf.base64)), (c) => c.charCodeAt(0));
    const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
    const fileHash = Array.from(new Uint8Array(hashBuf)).map((x) => x.toString(16).padStart(2, "0")).join("");
    const path = `standalone/${invoiceId}/${crypto.randomUUID()}.pdf`;
    const { error: upErr } = await db.storage.from("invoice-files").upload(path, bytes, { contentType: "application/pdf" });
    if (upErr) return null;
    const { data: a } = await db.from("invoice_attachments").insert({ invoice_id: invoiceId, file_name: String(pdf.file_name ?? "精算書.pdf").slice(0, 200), mime_type: "application/pdf", storage_path: path, file_hash: fileHash, size_bytes: bytes.length }).select("id").maybeSingle();
    return a?.id ?? null;
  };
  const audit = (id: string, note: string, nv?: unknown) => db.from("invoice_audit_logs").insert({ entity_type: "invoice", entity_id: id, action: "auto_invoice_created", actor_type: "ai", note, new_value: nv ?? null });

  if (!grouped && existing && Number(existing.amount) === total) {
    if (!existing.source_attachment_id) { const aid = await attachPdf(existing.id); if (aid) await db.from("invoices").update({ attachment_id: aid, source_attachment_id: aid, updated_at: nowIso }).eq("id", existing.id); }
    return { status: "duplicate", invoice_id: existing.id, reason: "同額の下書きが既にあります" };
  }
  if (existing && existing.mf_journal_id) ck("duplicate", "重複なし", "ng", `同じ対象月の精算書が既にMF登録済み（伝票${existing.mf_journal_number ?? "-"}・${existing.amount}円）で、金額が違います（再発行の可能性）`);
  else ck("duplicate", "重複なし", "ok");

  let invTotal = total;
  // 2026-11-27: 法人まとめは、MF登録済みでもこの店舗の金額が同じなら新しい請求書を作らない（再送のたびに二重の下書きができるのを防ぐ）
  if (grouped && existing && existing.mf_journal_id) {
    const same = (existing.journal_draft?.debit_lines ?? []).find((l: any) => l.seisan_store === rule.store_label);
    if (same && Number(same.debit?.amount) === total) return { status: "duplicate", invoice_id: existing.id, reason: "この店舗の同額の行がMF登録済みの請求書にあります" };
  }
  if (grouped && existing && !existing.mf_journal_id) {   // 法人まとめ: 既存の下書きに、この店舗の行を追加／更新する
    const oldLines: any[] = existing.journal_draft?.debit_lines ?? [];
    const prev = oldLines.find((l: any) => l.seisan_store === rule.store_label);
    if (prev && Number(prev.debit?.amount) === total) {
      if (b.pdf?.base64) { const aid = await attachPdf(existing.id); if (aid && !existing.source_attachment_id) await db.from("invoices").update({ attachment_id: aid, source_attachment_id: aid, updated_at: nowIso }).eq("id", existing.id); }
      return { status: "duplicate", invoice_id: existing.id, reason: "この店舗の同額の行が既にあります" };
    }
    debitLines = [...oldLines.filter((l: any) => l.seisan_store !== rule.store_label), ...debitLines]
      .sort((a, c) => String(a.seisan_store ?? "").localeCompare(String(c.seisan_store ?? ""))).map((l, i) => ({ ...l, line_no: i + 1 }));
    invTotal = debitLines.reduce((t, l) => t + Number(l.debit?.amount ?? 0), 0);
    credit = { ...credit, amount: invTotal };
  }
  const draft = { version: 1, kind: "seisan_expense", status: problems.length ? "needs_review" : "ok", tenant_id: rule.exp_tenant, corporation_id: rule.exp_corporation_id,
    transaction_date: date, remark, debit_lines: debitLines, credit, credit_lines: [], totals: { debit: invTotal, credit: invTotal, invoice_total: invTotal }, adjustments: [], problems, warnings: [], created_at: nowIso };
  const stage = problems.length ? "journal_draft" : "ready_for_approval";
  const fields: Record<string, unknown> = {
    vendor_name: v?.name ?? rule.exp_payee_vendor, vendor_id: v?.id ?? null, corporation_id: rule.exp_corporation_id, amount: invTotal, due_date: payDue_(date),
    target_year_month: `${ym}-01`, journal_draft: draft, journal_draft_at: nowIso, current_stage: stage, blocked_reason: problems.length ? problems.join("／") : null,
    stage_updated_at: nowIso, checks: { checks, routes: [], checked_at: nowIso }, auto_ocr: { source: "seisan_issued", store, month: ym, transfer: total, transfer_ex: feeNet, tax, ...(grouped ? { grouped: true, stores: debitLines.map((l: any) => l.seisan_store) } : {}) }, auto_mode: "auto", updated_at: nowIso,
  };
  if (existing && !existing.mf_journal_id) {   // 再発行（金額が変わった）: 未登録の下書きを新しい内容に更新
    await db.from("invoices").update(fields).eq("id", existing.id);
    const aid = await attachPdf(existing.id); if (aid && (!grouped || !existing.source_attachment_id)) await db.from("invoices").update({ attachment_id: aid, source_attachment_id: aid }).eq("id", existing.id);
    await audit(existing.id, grouped ? `精算書の発行（${store}・${ym}）に合わせて、法人まとめの下書きに行を追加/更新（合計${invTotal}円）` : `精算書の再発行に合わせて、N-Style側の下書きを更新（${existing.amount}円→${total}円）`, { invoice_id: existing.id, stage });
    return { status: "updated", invoice_id: existing.id };
  }
  const { data: ins, error } = await db.from("invoices").insert({ ...fields, email_id: null, invoice_status: "draft", intake_source: "api", biz_key: existing ? null : bizKey }).select("id").maybeSingle();
  if (error) return { status: "error", reason: error.message.slice(0, 150) };
  const aid = await attachPdf(ins!.id as string); if (aid) await db.from("invoices").update({ attachment_id: aid, source_attachment_id: aid }).eq("id", ins!.id);
  await audit(ins!.id as string, `精算書の発行（${store}・${ym}）から、N-Style側の仕訳（運営委託費／未払金）を自動で下書き作成 → ${stage === "ready_for_approval" ? "承認待ち" : "要確認: " + problems.join("／")}`, { invoice_id: ins!.id, stage });
  return { status: "created", invoice_id: ins!.id, stage };
}

// ==SALES-ISSUE-BEGIN==
// ---- 2026-12-22: 発行の知らせ（seisan_issued）で、運営会社が切り替わった店の「売上側の下書き」も作る（案ア）----
// 作るのは、型の period_overrides に sales_override があり、必須8項目がそろう店・月だけ（トーホーの店は今までどおりメール経路のみ＝ここでは何も作らない）。
// 金額は発行の知らせの振込額（transfer）だけを使う。鍵はメール経路と同じ「取引先|seisan:店|月|sales」なので、同じ店×月は1件のまま。
// N-Style側の経費の下書き（seisanIssuedExpense）は変更しない。売上側が失敗しても経費側の結果は変わらない。
const salesBizKeyOf = (vendorId: string, rule: any, ym: string) => `${vendorId}|seisan:${norm(rule.store_label)}|${ym}|sales`;
function salesOnIssueDecision(rule: any): "off" | "incomplete" | "create" {
  if (rule?._sales_override_incomplete) return "incomplete";
  if (rule?._sales_overridden && rule.sales_enabled === true) return "create";
  return "off";
}
// 売上の仕訳の行（借方=売掛金・貸方=売上）。メール経路（buildSeisan）と発行の経路（seisanIssuedSales）の両方がこの関数で組み立てる
function salesJournalLines(rule: any, mo: string, total: number) {
  const remark = fillTpl(rule.sales_remark_tpl, "{mo}分", { mo });
  const debitLines = [{ line_no: 1, store_id: null, store_name: null, remark,
    debit: { account: rule.sales_receivable_account, sub_account: rule.sales_receivable_sub, department: null, tax: { kind: "purchase", rate: 0 }, amount: total, net_amount: total }, rule: { source: "ledger", version: 1 } }];
  const creditLines = [{ line_no: 1, account: rule.sales_revenue_account, sub_account: rule.sales_revenue_sub, department: rule.sales_department,
    tax: { kind: "sales", rate: 10, name: "課税売上 10%" }, amount: total, remark }];
  return { debitLines, creditLines, remark };
}
function buildSalesIssueDraft(rule: any, ym: string, total: number, payDue: string, nowIso: string, problems: string[]) {
  const mo = `${Number(ym.slice(5, 7))}月`; const date = monthEnd(ym); const { debitLines, creditLines, remark } = salesJournalLines(rule, mo, total);
  const debitTotal = total, creditTotal = total;
  return {
    version: 1, kind: "sales_deposit", status: problems.length ? "needs_review" : "ok", tenant_id: rule.sales_tenant, corporation_id: rule.sales_corporation_id,
    transaction_date: date, remark, debit_lines: debitLines, credit: null, credit_lines: creditLines,
    totals: { debit: debitTotal, credit: creditTotal, invoice_total: total }, adjustments: [], problems, warnings: [], created_at: nowIso,
    // MFに登録されたとき、入金予定表（ar_receivables）に1行つくるための情報（DBのトリガーが使う。金額は請求書の amount を使う）
    ar_plan: { source_name: rule.sales_customer_vendor, source_table: "seisan_sales_issue", year_month: ym, corporation_id: rule.sales_corporation_id, store_id: rule.sales_store_id ?? null, expected_date: payDue },
  };
}
const payDueOf = (date: string): string => { const t = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); if (date >= t) return date; const [yy, mm] = t.split("-").map(Number); return new Date(Date.UTC(yy, mm, 0)).toISOString().slice(0, 10); };
// 精算書PDFを請求書に添付する（invoice-files に保存→invoice_attachments に記録）。失敗しても請求書の作成は止めない（null を返す）
async function attachPdfToInvoice(db: any, b: any, invoiceId: string): Promise<string | null> {
  try {
    const pdf = b.pdf; if (!pdf?.base64) return null;
    const bytes = Uint8Array.from(atob(String(pdf.base64)), (c) => c.charCodeAt(0));
    const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
    const fileHash = Array.from(new Uint8Array(hashBuf)).map((x) => x.toString(16).padStart(2, "0")).join("");
    const path = `standalone/${invoiceId}/${crypto.randomUUID()}.pdf`;
    const { error: upErr } = await db.storage.from("invoice-files").upload(path, bytes, { contentType: "application/pdf" });
    if (upErr) return null;
    const { data: a } = await db.from("invoice_attachments").insert({ invoice_id: invoiceId, file_name: String(pdf.file_name ?? "精算書.pdf").slice(0, 200), mime_type: "application/pdf", storage_path: path, file_hash: fileHash, size_bytes: bytes.length }).select("id").maybeSingle();
    if (!a?.id) return null;
    await db.from("invoices").update({ attachment_id: a.id, source_attachment_id: a.id }).eq("id", invoiceId);   // 登録の画面は、この印が無いと「PDFが添付されていない」と止める
    return a.id as string;
  } catch (_e) { return null; }
}
async function seisanIssuedSales(db: any, b: any, res: any) {
  const ym = /^\d{4}-\d{2}$/.test(String(b.month ?? "")) ? String(b.month) : null; const total = toInt(b.transfer);
  if (!ym || total == null || total <= 0 || res?.status === "skipped" || res?.status === "error") return { status: "off" };
  const { data: rules } = await db.from("seisan_statement_rules").select("*").eq("is_active", true);
  const rule0 = (rules ?? []).find((r: any) => (r.store_patterns ?? []).some((p: string) => norm(String(b.store ?? "")).includes(norm(p))));
  if (!rule0) return { status: "off" };
  const rule = applyRulePeriod(rule0, ym);
  const dec = salesOnIssueDecision(rule);
  if (dec === "off") return { status: "off" };
  const audit = (id: string, note: string, nv?: unknown) => db.from("invoice_audit_logs").insert({ entity_type: "invoice", entity_id: id, action: "auto_invoice_created", actor_type: "ai", note, new_value: nv ?? null });
  if (dec === "incomplete") {
    const reason = `要確認: この月の売上側の上書きに必須の項目が足りないため、売上の下書きは作りませんでした（不足: ${rule._sales_override_incomplete.join("・")}）`;
    if (res?.invoice_id) await audit(res.invoice_id, reason);
    return { status: "needs_review", reason };
  }
  const nowIso = new Date().toISOString(); const date = monthEnd(ym);
  const v = await resolveVendor(db, rule.sales_customer_vendor);
  if (!v) { const reason = `要確認: 売上側の取引先「${rule.sales_customer_vendor}」が取引先マスタにないため、売上の下書きは作りませんでした`; if (res?.invoice_id) await audit(res.invoice_id, reason); return { status: "needs_review", reason }; }
  const bizKey = salesBizKeyOf(v.id, rule, ym);
  const { data: ex } = await db.from("invoices").select("id, amount, mf_journal_id, source_attachment_id").eq("biz_key", bizKey).neq("invoice_status", "cancelled").limit(1);
  const existing = ex?.[0] ?? null;
  if (existing && Number(existing.amount) === total) {
    // 同額（再送・backfill）: 添付がまだ無く、今回PDFがあるときだけ付ける（二重に付けない）
    if (!existing.source_attachment_id && b.pdf?.base64 && !b.dry) await attachPdfToInvoice(db, b, existing.id);
    return { status: "duplicate", invoice_id: existing.id, reason: "同額の売上の下書きが既にあります" };
  }
  // dry=true（11月のbackfillの事前確認）: 何も作らず、作るもの・金額・鍵だけ返す
  if (b.dry) return { status: "dry", would: existing ? (existing.mf_journal_id ? "create_review_draft" : "update") : "create", amount: total, biz_key: bizKey, tenant_id: rule.sales_tenant, corporation_id: rule.sales_corporation_id, department: rule.sales_department };
  const problems: string[] = [];
  if (existing?.mf_journal_id) problems.push(`重複なし（同じ対象月の売上が既にMF登録済み・${existing.amount}円で、金額が違います。再発行の可能性）`);
  // checks は経費側の発行の経路（seisanIssuedExpense）と同じ並び・同じ言葉（メール経路の checks のうち、メール固有の read・pdf だけが無い）
  const feeNet = toInt(b.transfer_ex), tax = toInt(b.tax);
  const checks: any[] = [{ key: "source", label: "精算書の発行（確定）から作成", status: "ok" }];
  if (feeNet != null && tax != null) checks.push({ key: "sum", label: "業務委託費（税抜）＋消費税＝振込金額", status: feeNet + tax === total ? "ok" : "ng", ...(feeNet + tax === total ? {} : { detail: `${feeNet}+${tax}≠${total}` }) });
  checks.push({ key: "rule", label: "店舗の仕訳の型がある", status: "ok", detail: String(rule.store_label ?? "") }, { key: "vendor", label: "取引先が確定", status: "ok" }, { key: "corporation", label: "法人が確定", status: rule.sales_corporation_id ? "ok" : "ng" }, { key: "balance", label: "仕訳の借方＝貸方", status: "ok" });
  const sumNg = checks.find((c) => c.key === "sum" && c.status === "ng"); if (sumNg) problems.push(`業務委託費（税抜）＋消費税＝振込金額（${sumNg.detail}）`);
  const draft = buildSalesIssueDraft(rule, ym, total, payDueOf(date), nowIso, problems);
  const stage = problems.length ? "journal_draft" : "ready_for_approval";
  const fields: Record<string, unknown> = { vendor_name: v.name, vendor_id: v.id, corporation_id: rule.sales_corporation_id, amount: total, due_date: date, target_year_month: `${ym}-01`,
    journal_draft: draft, journal_draft_at: nowIso, current_stage: stage, blocked_reason: problems.length ? problems.join("／") : null, stage_updated_at: nowIso,
    checks: { checks, routes: [], checked_at: nowIso }, auto_ocr: { source: "seisan_issued", side: "sales", store: b.store, month: ym, transfer: total, transfer_ex: toInt(b.transfer_ex), tax: toInt(b.tax) }, auto_mode: "auto", updated_at: nowIso };
  if (existing && !existing.mf_journal_id) {   // 金額が変わった再発行: 未登録の下書きを新しい内容に更新
    await db.from("invoices").update(fields).eq("id", existing.id);
    await audit(existing.id, `精算書の再発行に合わせて、売上の下書きを更新（${existing.amount}円→${total}円）`);
    await attachPdfToInvoice(db, b, existing.id);
    return { status: "updated", invoice_id: existing.id };
  }
  const { data: ins, error } = await db.from("invoices").insert({ ...fields, email_id: null, invoice_status: "draft", intake_source: "api", biz_key: existing ? null : bizKey }).select("id").maybeSingle();
  if (error) return { status: "error", reason: String(error.message ?? "").slice(0, 150) };
  await attachPdfToInvoice(db, b, ins!.id as string);   // 精算書のPDFを証憑として付ける（無いと登録の画面が止まる）
  await audit(ins!.id as string, `精算書の発行（${b.store}・${ym}）から、売上の下書きを自動で作成（運営会社の切り替え）→ ${stage === "ready_for_approval" ? "承認待ち" : "要確認: " + problems.join("／")}`, { invoice_id: ins!.id, stage });
  return { status: "created", invoice_id: ins!.id, stage };
}
// 発行の知らせの入口。N-Style側の経費は今までどおり（seisanIssuedExpense）。そのあと、売上側（運営会社が切り替わった店だけ）を作る。
async function seisanIssued(db: any, b: any) {
  const res: any = await seisanIssuedExpense(db, b);
  let sales: any = { status: "off" };
  try { sales = await seisanIssuedSales(db, b, res); } catch (e) { sales = { status: "error", reason: String((e as Error)?.message ?? e).slice(0, 150) }; }
  return { ...res, sales };
}
// ==SALES-ISSUE-END==

async function processEmail(db: any, emailId: string, secret: string) {
  const { data: email } = await db.from("invoice_emails").select("id, gmail_message_id, subject, received_at, mail_kind, auto_category, from_address").eq("id", emailId).maybeSingle();
  if (!email) return { email_id: emailId, status: "skipped", reason: "メールが見つかりません" };
  if (email.auto_category !== "sales_deposit" && email.mail_kind !== "sales") return { email_id: emailId, status: "skipped", reason: `売上入金のメールではありません（${email.auto_category ?? "未分類"}）` };
  const { data: existing } = await db.from("invoices").select("id").eq("email_id", emailId).limit(1);
  if (existing?.length) return markSkipped(db, emailId, "このメールには既に請求書（売上入金）があります");

  let { data: atts } = await db.from("invoice_attachments").select("id, email_id, invoice_id, file_name, mime_type, storage_path, size_bytes, ocr_done_at, zip_extracted_at").eq("email_id", emailId).order("created_at");
  // 2026-10-15: 精算書をZIPで送ってくる先（Thumz等）に対応。未展開のZIPは、ここで自動展開してから読む（従来は展開前に「PDFなし」で終わっていた）
  const zips = (atts ?? []).filter((a: any) => !a.zip_extracted_at && (/\.zip$/i.test(String(a.file_name ?? "")) || String(a.mime_type ?? "").includes("zip")));
  if (zips.length) {
    for (const z of zips) { try { await extractZipAttachment(db, z); } catch (e) { console.error("ZIP展開に失敗: " + e); } }
    ({ data: atts } = await db.from("invoice_attachments").select("id, email_id, invoice_id, file_name, mime_type, storage_path, size_bytes, ocr_done_at, zip_extracted_at").eq("email_id", emailId).order("created_at"));
  }
  const isSeisan = /業務委託料精算書/.test(String(email.subject ?? ""));
  // 精算書メールには NTT・電気料金・カード売上などの添付も付くため、「精算書」で始まる名前のPDFだけを読む
  let pdfs = (atts ?? []).filter((a: any) => String(a.mime_type ?? "") === "application/pdf" && (a.size_bytes ?? 0) <= 15 * 1024 * 1024 && (!isSeisan || /^精算書/.test(String(a.file_name ?? ""))));
  // 1通にNTT・光熱費・手数料などの添付が何枚も入っている場合は、名前に「精算書」「送金明細」を含むPDFだけを読む（無ければ全部）
  if (!isSeisan && pdfs.length > 2) { const hint = pdfs.filter((a: any) => /精算書|送金明細/.test(String(a.file_name ?? ""))); if (hint.length) pdfs = hint; }
  if (!pdfs.length) return markSkipped(db, emailId, isSeisan ? "精算書のPDFの添付がありません" : "送金明細のPDFの添付がありません");

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return { email_id: emailId, status: "error", reason: "ANTHROPIC_API_KEY が未設定です" };

  const created: string[] = []; const notes: string[] = [];
  for (const att of pdfs) {
    const { data: blob, error: dlErr } = await db.storage.from("invoice-files").download(att.storage_path);
    if (dlErr || !blob) { notes.push(`${att.file_name}: ファイルを取得できませんでした`); continue; }
    const b64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    const tool = isSeisan ? SEISAN_TOOL : TOOL;
    const call = (toolChoice: unknown) => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-5-5", max_tokens: 4000,
        system: "あなたは不動産の送金明細書を読み取る経理アシスタントです。表の数字は一桁ずつ正確に読み、書かれていない項目はnullにします。収入の明細は入居者（賃借人）ごとの行だけを入れ、「収入内訳」という合計欄は入れません。必ず extract_remittance_statement ツールで答えてください。",
        tools: [tool], tool_choice: toolChoice,
        messages: [{ role: "user", content: [{ type: "text", text: `メール件名: ${email.subject ?? ""}\n添付ファイル: ${att.file_name}\nこの送金明細書を読み取ってください。` }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }] }],
      }),
    });
    let res = await call({ type: "tool", name: tool.name });
    if (res.status === 400 && (await res.clone().text().catch(() => "")).includes("tool_choice")) res = await call({ type: "auto" });
    if (!res.ok) { notes.push(`${att.file_name}: AI読み取りに失敗（${res.status}）`); continue; }
    const j = await res.json();
    const ex = (j.content ?? []).find((c: any) => c.type === "tool_use")?.input;
    if (!ex) { notes.push(`${att.file_name}: 読み取り結果が得られませんでした`); continue; }

    if (isSeisan) {
      const rs = await buildSeisan(db, email, att, ex, created.length === 0);
      created.push(...rs.ids); notes.push(`${att.file_name}: ${rs.note}`);
    } else {
      const r = await buildAndSave(db, email, att, ex, pdfs.length > 1);
      if (r.invoice_id) created.push(r.invoice_id);
      notes.push(`${att.file_name}: ${r.note}`);
    }
    await db.from("invoice_attachments").update({ ocr_done_at: new Date().toISOString() }).eq("id", att.id);
  }
  await db.from("invoice_emails").update({ auto_invoice_at: new Date().toISOString(), auto_invoice_note: `売上入金: 下書き${created.length}件／${notes.join("／")}`.slice(0, 500) }).eq("id", emailId);
  return { email_id: emailId, status: created.length ? "created" : "none", created, notes };
}

async function buildAndSave(db: any, email: any, att: any, ex: any, bundle = false): Promise<{ invoice_id?: string; note: string }> {
  const problems: string[] = []; const warnings: string[] = [];
  const checks: any[] = [];
  const ck = (key: string, label: string, status: "ok" | "warn" | "ng" | "na", detail?: string) => { checks.push({ key, label, status, ...(detail ? { detail } : {}) }); if (status === "ng") problems.push(detail ? `${label}（${detail}）` : label); };

  // 送金明細・精算書ではない書類（光熱費の請求書など）は、下書きを作らない
  const hasAmounts = (Array.isArray(ex.income_items) && ex.income_items.some((x: any) => toInt(x?.gross) || toInt(x?.net))) || toInt(ex.remit_total?.gross) != null;
  if (!hasAmounts && bundle) return { note: "送金明細・精算書ではない書類のため、作成しませんでした" };   // 添付が複数ある通で金額が読めない書類＝別の書類。1通1枚で読めないときは、要確認として下書きを残す（見失わないため）

  // 送金者→取引先・法人
  const senderName = String(ex.sender ?? "株式会社ゼン・ランド");
  const v = await resolveVendor(db, senderName);
  ck("vendor", "取引先（送金者）が確定", v ? "ok" : "ng", v ? undefined : `「${senderName}」が取引先マスタにありません`);

  // 物件の仕訳の型
  const prop = norm(ex.property_name);
  const { data: rules } = await db.from("receivable_property_rules").select("*").eq("is_active", true);
  const rule = (rules ?? []).find((r: any) => prop && prop.includes(norm(r.property_pattern)) && (!v || normCompany(r.vendor_key) === normCompany(v.name)));
  ck("property", "物件の仕訳の型がある", rule ? "ok" : "ng", rule ? `${rule.property_label ?? rule.property_pattern}` : `物件「${ex.property_name ?? "不明"}」の仕訳の型が未登録です`);
  const corporationId = rule?.corporation_id ?? v?.corp ?? null;
  ck("corporation", "宛先の法人が確定", corporationId ? "ok" : "ng");

  // 金額の読み取りと検算
  const layout: string = rule?.layout ?? "by_tenant";   // by_tenant=入居者×税区分ごとに貸方（ゼン・ランド）／total=収入合計・支出合計の1行ずつ（Thumzの業務委託精算書）
  const incomeItems: any[] = (Array.isArray(ex.income_items) ? ex.income_items : []).filter((x: any) => toInt(x?.gross) || toInt(x?.net));
  const expenseItems: any[] = (Array.isArray(ex.expense_items) ? ex.expense_items : []).filter((x: any) => toInt(x?.gross) || toInt(x?.net));
  const grossOf = (x: any) => toInt(x?.gross) ?? ((toInt(x?.net) ?? 0) + (toInt(x?.tax) ?? 0));
  const netOf = (x: any) => toInt(x?.net) ?? ((toInt(x?.gross) ?? 0) - (toInt(x?.tax) ?? 0));
  const incomeSum = incomeItems.reduce((t, x) => t + grossOf(x), 0);
  const expenseSum = expenseItems.reduce((t, x) => t + grossOf(x), 0);
  const incomeTotal = toInt(ex.income_total?.gross), expenseTotal = toInt(ex.expense_total?.gross) ?? 0, remit = toInt(ex.remit_total?.gross);
  if (!incomeItems.length || remit == null) ck("read", "明細書の読み取り", "ng", "収入の明細または送金額（支払金額）を読み取れませんでした");
  else ck("read", "明細書の読み取り", "ok");
  if (layout === "total") {
    // 精算書は明細が税抜で書かれているため、税抜の明細合計＝税抜の小計で確認する
    const inNet = toInt(ex.income_total?.net), exNet = toInt(ex.expense_total?.net);
    const inSumNet = incomeItems.reduce((t, x) => t + netOf(x), 0), exSumNet = expenseItems.reduce((t, x) => t + netOf(x), 0);
    if (inNet != null) ck("income_sum", "収入（入金）の明細合計＝小計（税抜）", inSumNet === inNet ? "ok" : "ng", inSumNet === inNet ? undefined : `明細合計${inSumNet}／小計${inNet}`);
    if (exNet != null && expenseItems.length) ck("expense_sum", "経費の明細合計＝小計（税抜）", exSumNet === exNet ? "ok" : "ng", exSumNet === exNet ? undefined : `明細合計${exSumNet}／小計${exNet}`);
    const classes = new Set([...incomeItems, ...expenseItems].map((x) => String(x.tax_class ?? "taxable_10")));
    ck("tax_class", "税区分が10%課税のみ", classes.size === 1 && classes.has("taxable_10") ? "ok" : "ng", classes.size === 1 && classes.has("taxable_10") ? undefined : "10%課税以外の行があります（この形式は未対応のため、人が確認してください）");
  } else {
    if (incomeTotal != null) ck("income_sum", "収入の明細合計＝収入合計", incomeSum === incomeTotal ? "ok" : "ng", incomeSum === incomeTotal ? undefined : `明細合計${incomeSum}／収入合計${incomeTotal}`);
    if (expenseItems.length) ck("expense_sum", "支出の明細合計＝支出合計", expenseSum === expenseTotal ? "ok" : "ng", expenseSum === expenseTotal ? undefined : `明細合計${expenseSum}／支出合計${expenseTotal}`);
  }
  if (remit != null && incomeTotal != null) ck("remit", "収入合計−支出合計＝送金額（支払金額）", incomeTotal - expenseTotal === remit ? "ok" : "ng", incomeTotal - expenseTotal === remit ? undefined : `${incomeTotal}−${expenseTotal}≠${remit}`);

  const ym = /^\d{4}-\d{2}$/.test(String(ex.target_month ?? "")) ? String(ex.target_month) : null;
  if (!ym) warnings.push("対象月を読み取れませんでした（計上日は送金日にしています）");
  const remitDate0 = /^\d{4}-\d{2}-\d{2}$/.test(String(ex.remit_date ?? "")) ? String(ex.remit_date) : (ym ? monthEnd(ym) : String(email.received_at ?? "").slice(0, 10));
  const remitDate = rule?.date_basis === "month_end" && ym ? monthEnd(ym) : remitDate0;   // 計上日: 送金日（ゼン・ランド）／対象月の末日（Thumz）
  const month = ym ? Number(ym.slice(5, 7)) : null;
  const label = String(rule?.remark_label ?? ex.property_name ?? "");
  const mm = month ? `${month}月分` : "";
  const remarkBase = [label, mm].filter(Boolean).join("　");
  const remarkRecv = fillTpl(rule?.remark_recv_tpl, "{label}　{m}", { label, m: mm });
  const remarkFee = fillTpl(rule?.remark_fee_tpl, "{label}　{m}", { label, m: mm });

  // 仕訳の下書き
  const debitLines: any[] = []; const creditLines: any[] = [];
  if (rule && remit != null && incomeItems.length) {
    let ln = 1;
    debitLines.push({ line_no: ln++, store_id: null, store_name: null, remark: remarkRecv,
      debit: { account: rule.receivable_account, sub_account: rule.receivable_sub, department: null, tax: { kind: "purchase", rate: 0 }, amount: remit, net_amount: remit }, rule: { source: "ledger", version: 1 } });
    if (layout === "total") {
      if (expenseTotal > 0) debitLines.push({ line_no: ln++, store_id: null, store_name: null, remark: remarkFee,
        debit: { account: rule.fee_account, sub_account: rule.fee_sub, department: rule.department_name, tax: { kind: "purchase", rate: 10 }, amount: expenseTotal, net_amount: toInt(ex.expense_total?.net) ?? expenseTotal }, rule: { source: "ledger", version: 1 } });
      if (incomeTotal != null) creditLines.push({ line_no: 1, account: rule.revenue_account, sub_account: rule.revenue_sub, department: rule.department_name,
        tax: { kind: "sales", rate: 10, name: "課税売上 10%" }, amount: incomeTotal, remark: fillTpl(rule?.remark_rev_tpl, "{label}　{m}", { label, m: mm }) });
    } else {
      for (const x of expenseItems) {
        const rate = TAX_RATE[String(x.tax_class ?? "taxable_10")] ?? 10; const g = grossOf(x);
        debitLines.push({ line_no: ln++, store_id: null, store_name: null, remark: remarkFee,
          debit: { account: rule.fee_account, sub_account: rule.fee_sub, department: rule.department_name, tax: { kind: "purchase", rate }, amount: g, net_amount: toInt(x.net) ?? g }, rule: { source: "ledger", version: 1 } });
      }
      // 貸方: 入居者×税区分ごとに売上高
      const groups = new Map<string, { tenant: string; rate: number; gross: number }>();
      for (const x of incomeItems) {
        const rate = TAX_RATE[String(x.tax_class ?? "taxable_10")] ?? 10;
        const key = `${x.tenant ?? ""}|${rate}`; const g = groups.get(key) ?? { tenant: String(x.tenant ?? ""), rate, gross: 0 };
        g.gross += grossOf(x); groups.set(key, g);
      }
      let cn = 1;
      for (const g of groups.values()) {
        creditLines.push({ line_no: cn++, account: rule.revenue_account, sub_account: rule.revenue_sub, department: rule.department_name,
          tax: { kind: "sales", rate: g.rate, name: g.rate ? `課税売上 ${g.rate}%` : "対象外" }, amount: g.gross,
          remark: [remarkBase, g.tenant].filter(Boolean).join("　").slice(0, 100) }); // 摘要=「◯◯　9月分　入居者名」（ユーザー指示: 入居者名も入れる）
      }
    }
  }
  const debitTotal = debitLines.reduce((t, d) => t + d.debit.amount, 0), creditTotal = creditLines.reduce((t, c) => t + c.amount, 0);
  ck("balance", "仕訳の借方＝貸方", debitLines.length && debitTotal === creditTotal ? "ok" : "ng", debitLines.length ? (debitTotal === creditTotal ? undefined : `借方${debitTotal}／貸方${creditTotal}`) : "仕訳を作れませんでした");
  ck("pdf", "送金明細のPDFが添付されている", "ok");

  // 重複（同じ管理会社×物件×対象月）
  const bizKey = v && rule && ym ? `${v.id}|sales:${norm(rule.property_pattern)}|${ym}` : null;
  if (bizKey) {
    const { data: dup } = await db.from("invoices").select("id").eq("biz_key", bizKey).neq("invoice_status", "cancelled").limit(1);
    ck("duplicate", "重複なし", dup?.length ? "ng" : "ok", dup?.length ? "同じ物件・同じ対象月の送金明細が既にあります" : undefined);
  } else ck("duplicate", "重複なし", "na");

  const status = problems.length ? "needs_review" : "ok";
  const draft = {
    version: 1, kind: "sales_deposit", status, tenant_id: rule?.tenant_id ?? "nstyle", corporation_id: corporationId,
    transaction_date: remitDate, remark: remarkBase, debit_lines: debitLines, credit: null, credit_lines: creditLines,
    totals: { debit: debitTotal, credit: creditTotal, invoice_total: remit }, adjustments: [], problems, warnings, created_at: new Date().toISOString(),
  };
  const stage = problems.length ? "journal_draft" : "ready_for_approval";
  const blocked = problems.length ? problems.join("／") : null;

  const row: Record<string, unknown> = {
    email_id: email.id, attachment_id: att.id, source_attachment_id: att.id, source_message_id: email.gmail_message_id ?? null, received_at: email.received_at ?? null,
    vendor_name: v?.name ?? senderName, vendor_id: v?.id ?? null, corporation_id: corporationId, amount: remit, due_date: remitDate,
    target_year_month: ym ? `${ym}-01` : null, invoice_status: "draft", intake_source: "email_auto", biz_key: problems.some((p) => p.startsWith("重複")) ? null : bizKey,
    invoice_number: null, journal_draft: draft, journal_draft_at: new Date().toISOString(), current_stage: stage, blocked_reason: blocked,
    stage_updated_at: new Date().toISOString(), checks: { checks, routes: [], checked_at: new Date().toISOString() },
    auto_ocr: ex, auto_mode: "auto",
  };
  const { data: ins, error } = await db.from("invoices").insert(row).select("id").maybeSingle();
  if (error) {
    if (String(error.code) === "23505") return { note: "同じ物件・同じ対象月の送金明細が既にあるため、作成しませんでした" };
    return { note: "下書きの作成に失敗: " + error.message.slice(0, 150) };
  }
  await logAudit(db, email.id, "auto_invoice_created",
    `売上入金（送金明細）を自動で下書き作成（物件=${ex.property_name ?? "不明"}／対象月=${ym ?? "不明"}／送金額=${remit ?? "不明"}）→ ${stage === "ready_for_approval" ? "承認待ち" : "要確認: " + (blocked ?? "")}`, { invoice_id: ins!.id, stage });
  return { invoice_id: ins!.id as string, note: stage === "ready_for_approval" ? "承認待ちに並べました" : "要確認で止めました: " + (blocked ?? "") };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "JSONの読み取りに失敗しました" }, 400); }
  const db = svc();
  // 精算ダッシュボード(GAS)からの「精算書の発行」通知は、PL_SYNC_TOKEN（GASと同じ共有トークン）で認証する
  if (body?.action === "seisan_issued") {
    const tk = Deno.env.get("PL_SYNC_TOKEN");
    let okAuth = !!tk && String(body?.token ?? "").trim() === tk.trim();
    if (!okAuth && body?.secret) { const { data: sr0 } = await db.from("app_secrets").select("value").eq("key", "invoice_intake_secret").maybeSingle(); okAuth = !!sr0?.value && body.secret === sr0.value; }   // サーバー間の共有シークレットでも可（動作確認用）
    if (!okAuth) return json({ error: "認証エラー" }, 401);
    try { return json({ success: true, result: await seisanIssued(db, body) }); }
    catch (e) { return json({ error: "処理中にエラー: " + String((e as Error)?.message ?? e) }, 500); }
  }
  // 2026-12-01: 画面の「売上の書類をアップロード」「売上入金にする」。ログインユーザー（invoice_can_access）で呼ぶ
  if (body?.action === "process_upload") {
    const uc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: ok } = await uc.rpc("invoice_can_access");
    if (ok !== true) return json({ error: "権限がありません" }, 403);
    if (!body?.invoice_id) return json({ error: "invoice_id が必要です" }, 400);
    const { data: vis } = await uc.from("invoices").select("id").eq("id", body.invoice_id).maybeSingle();
    if (!vis) return json({ error: "対象が見つからないか権限がありません" }, 403);
    try { return json({ success: true, result: await processSalesUpload(db, body.invoice_id, Deno.env.get("ANTHROPIC_API_KEY")) }); }
    catch (e) { return json({ error: "処理中にエラー: " + String((e as Error)?.message ?? e) }, 500); }
  }
  const { data: sr, error: se } = await db.from("app_secrets").select("value").eq("key", "invoice_intake_secret").maybeSingle();
  if (se) return json({ error: "シークレット確認に失敗しました: " + se.message }, 500);
  if (!sr?.value || body?.secret !== sr.value) return json({ error: "認証エラー" }, 401);
  try {
    // 2026-10-19: すでに発行済みで下書きが作られなかった精算書の後追い作成（店舗名のルール不一致で飛ばされた分）。
    // 精算ダッシュボードから金額だけを取り（メールは送らない）、seisanIssuedで下書きを作る。dry=trueなら金額確認だけ。PDFは付かない
    if (body?.action === "seisan_backfill") {
      const tk = Deno.env.get("PL_SYNC_TOKEN"); if (!tk) return json({ error: "PL_SYNC_TOKEN が未設定です" }, 500);
      const out: any[] = [];
      for (const it of (Array.isArray(body.items) ? body.items : [])) {
        const store = String(it.store ?? ""), month = String(it.month ?? "");
        try {
          const gr = await fetch(SEISAN_API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ fn: "sd_apiTransferEx", args: [tk, store, month] }) });
          const outer: any = JSON.parse(await gr.text()); const t = outer?.result ?? outer;
          if (!t?.found || !t?.hasSales) { out.push({ store, month, status: "skipped", reason: t?.reason ?? outer?.error ?? "金額を取得できません" }); continue; }
          const info = { store, month, paid: !!t.paid, transfer: t.transfer, transfer_ex: t.transferEx, tax: Number(t.transfer) - Number(t.transferEx) };
          if (body.dry) { let sales_plan: any = null; try { sales_plan = await seisanIssuedSales(db, { store, month, transfer: t.transfer, transfer_ex: t.transferEx, tax: info.tax, dry: true }, { status: "dry" }); } catch (e) { sales_plan = { status: "error", reason: String((e as Error)?.message ?? e).slice(0, 120) }; } out.push({ ...info, status: "dry", sales_plan }); continue; }
          let pdf: any = undefined;   // with_pdf=true: 精算ダッシュボードから精算書PDFを作り直して受け取り、請求書に添付する
          if (body.with_pdf) {
            const pr = await fetch(SEISAN_API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ fn: "sd_apiGetSettlementPdf", args: [tk, store, month] }) });
            const po: any = JSON.parse(await pr.text()); const pt = po?.result ?? po;
            if (!pt?.ok) { out.push({ ...info, status: "error", reason: "精算書PDFを取得できません: " + (pt?.error ?? po?.error ?? "不明") }); continue; }
            pdf = { file_name: pt.file_name, base64: pt.base64 };
          }
          out.push({ ...info, status: "done", result: await seisanIssued(db, { store, month, transfer: t.transfer, transfer_ex: t.transferEx, tax: info.tax, pdf }) });
        } catch (e) { out.push({ store, month, status: "error", reason: String((e as Error)?.message ?? e) }); }
      }
      return json({ success: true, items: out });
    }
    if (body?.action === "scan") {
      const since = body.since ? new Date(body.since).toISOString() : new Date(Date.now() - 7 * 86400e3).toISOString();
      const limit = Math.min(Number(body.limit) || 10, 30);
      const { data: mails } = await db.from("invoice_emails").select("id").eq("auto_category", "sales_deposit").is("auto_invoice_at", null).gte("received_at", since).order("received_at", { ascending: true }).limit(limit);
      const results = [];
      for (const m of mails ?? []) results.push(await processEmail(db, m.id as string, body.secret));
      return json({ success: true, processed: results.length, results });
    }
    if (!body?.email_id) return json({ error: "email_id が必要です" }, 400);
    return json({ success: true, result: await processEmail(db, body.email_id, body.secret) });
  } catch (e) {
    return json({ error: "処理中にエラー: " + String((e as Error)?.message ?? e) }, 500);
  }
});
