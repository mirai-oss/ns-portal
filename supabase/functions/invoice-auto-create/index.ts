// 請求書メール自動処理 Phase2: invoice自動生成（担当C・2026-10-13）
//
// 自動分類(Phase1)で auto_category='invoice_attachment'（請求書が添付されたメール）と判定されたメールの添付を
// 既存の invoice-ocr（複数請求書の検出に対応）で読み取り、下書きinvoice（invoice_status='draft'・intake_source='email_auto'）を作る。
// ・人が内容を確認して承認するまでMFには何も登録しない（AI=下書き・人=承認）。このFunctionはinvoicesへ下書きを書くだけ。
// ・二重処理の防止（設計書§10）: ①同じ添付は再処理しない（invoice_attachments.ocr_done_at）②同じファイル(ハッシュ)は読まない
//   ③業務キー（取引先×請求番号／無ければ取引先×支払期限×税込合計）が同じ請求書が既にあれば作らず、到着の記録だけ残す
//   ④人が既にこのメールに請求書を作っていれば何もしない ⑤部分ユニーク索引(biz_key)で同時実行でも1件に集約
// ・人の手動分類(mail_kind)が invoice 以外のメールは対象外。
//
// 【2026-10-14追加】アップロード入口: { action:"process_invoice", invoice_id } … 人がスキャン/アップロードした請求書（invoices.intake_source='manual'・email_id無し）を、
//   同じ流れに乗せる（読み取り→取引先・法人の判定→重複確認→明細・仕訳下書き・検算→承認待ち）。画面からはログインJWT（invoice_can_access）で呼べる。
//   人が入力した取引先・法人・店舗は上書きしない。複数の請求書が1つのファイルに入っていれば、2件目以降は新しい下書きを作る。intake_source は 'upload_auto' に切り替える。
// 認証: invoice-intake と同じ共有シークレット（app_secrets.invoice_intake_secret）。
// 入力(JSON):
//   { secret, email_id }                                  … 1通を処理（invoice-intakeが分類直後に呼ぶ）
//   { secret, action:"scan", since?:ISO, limit?:number, dry_run?:boolean }
//                                                         … auto_category='invoice_attachment' かつ未処理のメールをまとめて処理（既定=直近48時間）
import { createClient } from "npm:@supabase/supabase-js@2";
import { extractZipAttachment } from "../_shared/zip-extract.ts";
import { decideCorp, loadCorpTables, invoiceNumberLooksLikeAccount, otherNumberIsUnreliable, type CorpTables } from "../_shared/corp-resolve.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const norm = (s: unknown) => String(s ?? "").normalize("NFKC").replace(/\s+/g, "").toLowerCase();
// 会社名の揺れ（株式会社／(株)／㈱／有限会社 …）を落として比較する
const normCompany = (s: unknown) =>
  norm(s).replace(/株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(合\)|\(同\)|㈱|㈲|㈳|\(株式\)/g, "").replace(/[()（）・\-ー]/g, "");

async function resolveVendor(db: any, name: string | null): Promise<{ id: string; corp: string | null } | null> {
  const n = normCompany(name);
  if (!n) return null;
  const [{ data: vendors }, { data: aliases }] = await Promise.all([
    db.from("vendors").select("id, name, name_aliases, default_corporation_id, is_active, created_at").eq("is_active", true),
    db.from("vendor_aliases").select("vendor_id, alias").eq("is_active", true),
  ]);
  const hit = new Map<string, string | null>();
  for (const v of vendors ?? []) {
    if (normCompany(v.name) === n || (v.name_aliases ?? []).some((a: string) => normCompany(a) === n)) hit.set(v.id, v.default_corporation_id ?? null);
  }
  const byId = new Map((vendors ?? []).map((v: any) => [v.id, v]));
  for (const a of aliases ?? []) {
    if (normCompany(a.alias) === n && byId.has(a.vendor_id)) hit.set(a.vendor_id, (byId.get(a.vendor_id) as any).default_corporation_id ?? null);
  }
  if (hit.size === 0) return null; // 未登録 → 取引先は未確定のまま（人が確認）
  if (hit.size > 1) {
    // 全く同じ名前の取引先が重複登録されている場合（例: 株式会社カカクコムが複数）は、同一取引先とみなして
    // 「既定の法人が設定済み→最も古い登録」を採用する。名前が違う複数候補（本当に曖昧）は確定しない
    const cands = [...hit.keys()].map((id) => byId.get(id) as any);
    const names = new Set(cands.map((c) => normCompany(c.name)));
    if (names.size !== 1) return null;
    cands.sort((a, b) => (b.default_corporation_id ? 1 : 0) - (a.default_corporation_id ? 1 : 0) || String(a.created_at).localeCompare(String(b.created_at)));
    return { id: cands[0].id, corp: cands[0].default_corporation_id ?? null };
  }
  const [id, corp] = [...hit.entries()][0];
  return { id, corp };
}

async function resolveCorporation(db: any, addressee: string | null): Promise<string | null> {
  const n = normCompany(addressee);
  if (!n) return null;
  const [{ data: corps }, { data: aliases }] = await Promise.all([
    db.from("corporations").select("id, name"),
    db.from("corporation_aliases").select("corporation_id, alias").eq("is_active", true),
  ]);
  const hit = new Set<string>();
  for (const c of corps ?? []) if (normCompany(c.name) === n) hit.add(c.id);
  for (const a of aliases ?? []) if (normCompany(a.alias) === n) hit.add(a.corporation_id);
  return hit.size === 1 ? [...hit][0] : null;
}

// 取引先マスタに同じ名前の取引先が重複登録されていても重複を見逃さないよう、同名（会社名の揺れを除いて一致）の取引先IDを全部返す
async function sameNameVendorIds(db: any, vendorId: string): Promise<string[]> {
  const { data: vs } = await db.from("vendors").select("id, name");
  const me = (vs ?? []).find((v: any) => v.id === vendorId);
  if (!me) return [vendorId];
  const n = normCompany(me.name);
  return (vs ?? []).filter((v: any) => normCompany(v.name) === n).map((v: any) => v.id);
}

function bizKeyOf(vendorId: string | null, invoiceNumber: string | null, dueDate: string | null, amount: number | null): string | null {
  if (!vendorId) return null;
  // 2026-11-09: 毎月同じ「請求番号」（実際は顧客番号。例: 藤ビルメンテナンス 9504103）を書く取引先があり、番号だけで重複扱いにすると、翌月分が「重複」で自動作成されなかった。番号＋金額で見る
  if (invoiceNumber && norm(invoiceNumber)) return amount != null ? `${vendorId}|no:${norm(invoiceNumber)}|amt:${Math.round(amount)}` : `${vendorId}|no:${norm(invoiceNumber)}`;
  if (dueDate && amount != null) return `${vendorId}|due:${dueDate}|amt:${Math.round(amount)}`;
  return null;
}

async function logAudit(db: any, emailId: string, action: string, note: string, newValue?: unknown) {
  await db.from("invoice_audit_logs").insert({ entity_type: "invoice_email", entity_id: emailId, action, actor_type: "ai", note, new_value: newValue ?? null });
}

// 恒久的にスキップするメールは、スキャンで何度も拾わないよう「処理済み」の印とメモを残す
async function markSkipped(db: any, emailId: string, reason: string, dryRun?: boolean) {
  if (!dryRun) await db.from("invoice_emails").update({ auto_invoice_at: new Date().toISOString(), auto_invoice_note: "作成なし: " + reason }).eq("id", emailId);
  return { email_id: emailId, status: "skipped", reason };
}


// ---- アップロード入口（2026-10-14）----
async function processUploadedInvoice(db: any, invoiceId: string, secret: string) {
  const { data: inv } = await db.from("invoices").select("*").eq("id", invoiceId).maybeSingle();
  if (!inv) return { invoice_id: invoiceId, status: "skipped", reason: "請求書が見つかりません" };
  if (inv.mf_journal_id) return { invoice_id: invoiceId, status: "skipped", reason: "MF登録済みです" };
  if (inv.email_id) return { invoice_id: invoiceId, status: "skipped", reason: "メール由来の請求書は、メール側の自動処理で扱います" };
  if (inv.auto_ocr || inv.current_stage) return { invoice_id: invoiceId, status: "skipped", reason: "既に自動処理済みです" };
  if (inv.auto_mode === "manual") return { invoice_id: invoiceId, status: "skipped", reason: "手動に切り替えられています" };

  const { data: atts } = await db.from("invoice_attachments").select("id, file_name, mime_type").eq("invoice_id", invoiceId).order("created_at");
  const readable = (atts ?? []).filter((a: any) => { const mt = String(a.mime_type ?? ""); return mt === "application/pdf" || mt.startsWith("image/"); });
  if (!readable.length) return { invoice_id: invoiceId, status: "skipped", reason: "PDF・画像の添付がありません" };

  // 会社・店舗の表は、AI読み取り（費用がかかる）より前に読む。読めなければここで止める（請求書は下書きのまま残り、読み取りの費用はかからない）
  let corpTables: CorpTables;
  try { corpTables = await loadCorpTables(db); }
  catch (e) { return { invoice_id: invoiceId, status: "error", reason: "会社・店舗の表を読めませんでした。少し待ってから、もう一度アップロードしてください（" + String((e as Error).message).slice(0, 100) + "）" }; }
  const ocrRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/invoice-ocr`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
    body: JSON.stringify({ invoice_id: invoiceId, mail_kind: "invoice", internal_secret: secret }),
  });
  const ocr = await ocrRes.json().catch(() => ({}));
  if (!ocrRes.ok || !ocr.success) return { invoice_id: invoiceId, status: "error", reason: "AI読み取りに失敗: " + String(ocr.error ?? ocrRes.status).slice(0, 120) };
  const found: any[] = Array.isArray(ocr.invoices) ? ocr.invoices : [];
  const nowIso = new Date().toISOString();
  await db.from("invoice_attachments").update({ ocr_done_at: nowIso }).in("id", readable.map((a: any) => a.id));
  if (!found.length) return { invoice_id: invoiceId, status: "none_found", reason: "添付から請求書を検出できませんでした（手入力で処理してください）" };

  const kick = (id: string) => {
    const p = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/invoice-lines-ocr`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
      body: JSON.stringify({ secret, invoice_id: id }),
    }).catch((e) => console.error("明細OCRの依頼に失敗: " + e));
    const er = (globalThis as any).EdgeRuntime; if (er?.waitUntil) er.waitUntil(p);
  };
  const created: string[] = []; const dups: string[] = []; let first = true;
  for (const f of found) {
    const vendorName: string | null = f.vendor_name ?? null;
    const amount = f.amount != null && Number.isFinite(Number(f.amount)) ? Math.round(Number(f.amount)) : null;
    const dueDate: string | null = /^\d{4}-\d{2}-\d{2}$/.test(String(f.due_date ?? "")) ? f.due_date : null;
    // 請求書番号が、同じ書類の振込先の口座番号と同じなら、番号の読み間違い（2026-12 USENの二重の見逃しの原因）。番号なしとして扱い、取引先×支払期限×金額で重複を確認する
    const invoiceNumberRaw: string | null = f.invoice_number ? String(f.invoice_number).trim() : null;
    const numSuspect = invoiceNumberLooksLikeAccount(invoiceNumberRaw, f.bank_account_number);
    const invoiceNumber: string | null = numSuspect ? null : invoiceNumberRaw;
    // 1件目は、人が入力した取引先・法人があればそれを優先
    const v = first && inv.vendor_id ? { id: inv.vendor_id as string, corp: null as string | null } : await resolveVendor(db, vendorName);
    // 会社は「請求書の宛名」を最優先で決める（人が入れた会社はそのまま）。決めた根拠と、要確認の印を残す（2026-12-16 corp-resolve）
    const cd = decideCorp({ addressee: f.addressee_company ?? null, vendorDefaultCorp: v?.corp ?? null, presetCorp: first ? (inv.corporation_id ?? null) : null }, corpTables);
    const corporationId = cd.corporationId;
    const bizKey = bizKeyOf(v?.id ?? null, invoiceNumber, dueDate, amount);
    // 同じ請求書が既にあれば（自分自身を除く）、重複として印だけ付ける
    let dupId: string | null = null;
    if (v || invoiceNumber) {
      const vids = v ? await sameNameVendorIds(db, v.id) : [];
      let q = db.from("invoices").select("id").neq("invoice_status", "cancelled").neq("id", invoiceId);
      if (invoiceNumber && v) { q = q.in("vendor_id", vids).eq("invoice_number", invoiceNumber); if (amount != null) q = q.or(`amount.eq.${amount},and(amount.is.null,paid_amount.eq.${amount})`); }   // 同じ請求番号でも金額が違えば別の請求書（毎月同じ番号の取引先）
      else if (invoiceNumber && amount != null) q = q.eq("invoice_number", invoiceNumber).or(`amount.eq.${amount},and(amount.is.null,paid_amount.eq.${amount})`);
      else if (v && dueDate && amount != null) q = q.in("vendor_id", vids).eq("due_date", dueDate).or(`amount.eq.${amount},and(amount.is.null,paid_amount.eq.${amount})`);
      else q = q.eq("id", "00000000-0000-0000-0000-000000000000");
      const { data: d1 } = await q.limit(1); dupId = d1?.[0]?.id ?? null;
      // 番号が合わなくても見逃さない（届く順番で抜けないように）: 相手の番号が空・読み間違いなら、取引先×支払期限×金額が同じものを二重の疑いにする
      if (!dupId && invoiceNumber && v && dueDate && amount != null) {
        const { data: cands } = await db.from("invoices").select("id, invoice_number, auto_ocr").neq("invoice_status", "cancelled").neq("id", invoiceId)
          .in("vendor_id", vids).eq("due_date", dueDate).eq("amount", amount).limit(20);
        dupId = (cands ?? []).find((c: any) => otherNumberIsUnreliable(c))?.id ?? null;
      }
    }
    const src = readable.find((a: any) => f.source_hint && String(a.file_name).includes(String(f.source_hint))) ?? readable[0];
    const fields: Record<string, unknown> = {
      vendor_name: vendorName ?? inv.vendor_name, invoice_number: invoiceNumber, amount, due_date: dueDate,
      vendor_id: v?.id ?? null, corporation_id: corporationId ?? null, biz_key: dupId ? null : bizKey,
      attachment_id: src?.id ?? null, source_attachment_id: src?.id ?? null,
      intake_source: "upload_auto", auto_ocr: numSuspect ? { ...f, number_suspect: true, corp_review: cd.needsReview } : f, auto_mode: "auto", updated_at: nowIso,
      addressee_company: f.addressee_company ? String(f.addressee_company).slice(0, 200) : null,
      corp_source: cd.source, corp_needs_review: cd.needsReview || numSuspect,
    };
    if (first) {
      if (inv.vendor_name && !vendorName) fields.vendor_name = inv.vendor_name;
      if (dupId) fields.duplicate_suspected = true;
      const { error: upErr } = await db.from("invoices").update(fields).eq("id", invoiceId);
      if (upErr) {
        if (String(upErr.code) === "23505") { await db.from("invoices").update({ ...fields, biz_key: null, duplicate_suspected: true }).eq("id", invoiceId); dups.push(invoiceId); }
        else return { invoice_id: invoiceId, status: "error", reason: "下書きの更新に失敗: " + upErr.message.slice(0, 150) };
      } else if (dupId) dups.push(invoiceId);
      created.push(invoiceId);
      if (!dupId) kick(invoiceId);
      first = false;
    } else {
      if (dupId) { dups.push(dupId); continue; }
      const { data: ins, error: insErr } = await db.from("invoices").insert({ ...fields, email_id: null, invoice_status: "draft", received_at: inv.received_at ?? null }).select("id").maybeSingle();
      if (insErr) { if (String(insErr.code) === "23505") continue; continue; }
      created.push(ins!.id as string); kick(ins!.id as string);
    }
  }
  try { await db.from("invoice_audit_logs").insert({ entity_type: "invoice", entity_id: invoiceId, action: "auto_invoice_created", actor_type: "ai",
    note: `アップロードされた請求書を自動処理（下書き${created.length}件／重複の疑い${dups.length}件）` }); } catch (_) { /* 履歴の失敗は処理に影響させない */ }
  return { invoice_id: invoiceId, status: "processed", created, duplicates: dups.length };
}

async function processEmail(db: any, emailId: string, secret: string, opts: { dryRun?: boolean; force?: boolean } = {}) {
  const { data: email } = await db.from("invoice_emails")
    .select("id, gmail_message_id, subject, received_at, mail_kind, auto_category").eq("id", emailId).maybeSingle();
  if (!email) return { email_id: emailId, status: "skipped", reason: "メールが見つかりません" };
  if (email.auto_category !== "invoice_attachment" && !opts.force) return { email_id: emailId, status: "skipped", reason: `自動分類が請求書（添付あり）ではありません（${email.auto_category ?? "未分類"}）` };
  if (email.mail_kind && email.mail_kind !== "invoice") return markSkipped(db, emailId, `人が「${email.mail_kind}」に分類済みです`, opts.dryRun);

  const { data: existing } = await db.from("invoices").select("id").eq("email_id", emailId).limit(1);
  if (existing?.length) return markSkipped(db, emailId, "このメールには既に請求書があります（人が作成済み・処理済み）", opts.dryRun);

  // 2026-10-19: 請求書をZIPで送ってくる先（SSS等）に対応。未展開のZIPは、ここで自動展開してから読む（従来は展開前に「PDFなし」で終わり、請求書が作られなかった）
  if (!opts.dryRun) {
    const { data: za } = await db.from("invoice_attachments").select("id, email_id, invoice_id, file_name, mime_type, storage_path, size_bytes, zip_extracted_at").eq("email_id", emailId);
    for (const z of (za ?? []).filter((a: any) => !a.zip_extracted_at && (/\.zip$/i.test(String(a.file_name ?? "")) || String(a.mime_type ?? "").includes("zip")))) {
      try { await extractZipAttachment(db, z); } catch (e) { console.error("ZIP展開に失敗: " + e); }
    }
  }
  const { data: atts } = await db.from("invoice_attachments")
    .select("id, file_name, mime_type, file_hash, ocr_done_at, size_bytes").eq("email_id", emailId).order("created_at");
  const readable = (atts ?? []).filter((a: any) => {
    const mt = String(a.mime_type ?? "");
    return (mt === "application/pdf" || mt.startsWith("image/")) && (!a.ocr_done_at || opts.force);   // force（画面の「請求書を自動作成」）は、読み取り済みでも請求書が無ければやり直す
  });
  if (!readable.length) return markSkipped(db, emailId, "未処理のPDF・画像の添付がありません", opts.dryRun);

  // 同じファイル（ハッシュ）を既に読み取り済みなら読まない（別メールで届いた同じ請求書）
  const fresh: any[] = [];
  for (const a of readable) {
    if (a.file_hash) {
      const { data: dup } = await db.from("invoice_attachments").select("id").eq("file_hash", a.file_hash).neq("id", a.id).not("ocr_done_at", "is", null).limit(1);
      if (dup?.length) {
        if (!opts.dryRun) await db.from("invoice_attachments").update({ ocr_done_at: new Date().toISOString() }).eq("id", a.id);
        continue;
      }
    }
    fresh.push(a);
  }
  if (!fresh.length) {
    if (!opts.dryRun) {
      await db.from("invoice_emails").update({ auto_invoice_at: new Date().toISOString(), auto_invoice_note: "同じファイルを既に処理済みのため作成なし" }).eq("id", emailId);
      await logAudit(db, emailId, "auto_duplicate_skipped", "同じ添付ファイル（ハッシュ一致）を既に処理済みのため、請求書は作成しませんでした");
    }
    return { email_id: emailId, status: "skipped", reason: "同じファイルを既に処理済み" };
  }
  if (opts.dryRun) return { email_id: emailId, status: "would_process", subject: String(email.subject ?? "").slice(0, 50), files: fresh.map((a: any) => a.file_name) };

  // 既存のinvoice-ocrで読み取り（service role。複数請求書の検出に対応済み）
  const ocrRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/invoice-ocr`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
    },
    body: JSON.stringify({ email_id: emailId, mail_kind: "invoice", internal_secret: secret }),
  });
  const ocr = await ocrRes.json().catch(() => ({}));
  if (!ocrRes.ok || !ocr.success) {
    // 読み取り失敗は ocr_done_at を付けない（次回再試行できる）
    await db.from("invoice_emails").update({ auto_invoice_note: "読み取りに失敗: " + String(ocr.error ?? ocrRes.status).slice(0, 200) }).eq("id", emailId);
    return { email_id: emailId, status: "error", reason: "AI読み取りに失敗: " + String(ocr.error ?? ocrRes.status).slice(0, 120) };
  }
  const nowIso = new Date().toISOString();
  await db.from("invoice_attachments").update({ ocr_done_at: nowIso }).in("id", fresh.map((a: any) => a.id));

  const found: any[] = Array.isArray(ocr.invoices) ? ocr.invoices : [];
  if (!found.length) {
    await db.from("invoice_emails").update({ auto_invoice_at: nowIso, auto_invoice_note: "添付から請求書を検出できませんでした（要確認）" }).eq("id", emailId);
    await logAudit(db, emailId, "auto_invoice_none", "AI読み取りで請求書が検出できませんでした。人が確認してください");
    return { email_id: emailId, status: "none_found" };
  }

  const created: string[] = []; const skipped: string[] = [];
  let first = true;
  for (const f of found) {
    const vendorName: string | null = f.vendor_name ?? null;
    const amount = f.amount != null && Number.isFinite(Number(f.amount)) ? Math.round(Number(f.amount)) : null;
    const dueDate: string | null = /^\d{4}-\d{2}-\d{2}$/.test(String(f.due_date ?? "")) ? f.due_date : null;
    const invoiceNumber: string | null = f.invoice_number ? String(f.invoice_number).trim() : null;
    const v = await resolveVendor(db, vendorName);
    const corporationId = v?.corp ?? await resolveCorporation(db, f.addressee_company ?? null);
    const bizKey = bizKeyOf(v?.id ?? null, invoiceNumber, dueDate, amount);

    // ③同じ業務キーの請求書が既にあれば作らず、到着の記録だけ残す（入口がメール・アップロード・自動取得のどれでも1件に集約）
    if (v || invoiceNumber) {
      const vids = v ? await sameNameVendorIds(db, v.id) : [];
      let q = db.from("invoices").select("id, intake_source").neq("invoice_status", "cancelled");
      if (invoiceNumber && v) { q = q.in("vendor_id", vids).eq("invoice_number", invoiceNumber); if (amount != null) q = q.or(`amount.eq.${amount},and(amount.is.null,paid_amount.eq.${amount})`); }   // 同じ請求番号でも金額が違えば別の請求書（毎月同じ番号の取引先）
      else if (invoiceNumber && amount != null) q = q.eq("invoice_number", invoiceNumber).or(`amount.eq.${amount},and(amount.is.null,paid_amount.eq.${amount})`);   // 取引先が未確定でも、同じ請求番号・同じ金額なら重複
      else if (v && dueDate && amount != null) q = q.in("vendor_id", vids).eq("due_date", dueDate).or(`amount.eq.${amount},and(amount.is.null,paid_amount.eq.${amount})`);
      else q = q.eq("id", "00000000-0000-0000-0000-000000000000");
      const { data: dupInv } = await q.limit(1);
      if (dupInv?.length) {
        await logAudit(db, emailId, "auto_duplicate_skipped", `同じ請求書が既にあるため作成しませんでした（既存invoice=${dupInv[0].id}・取引先=${vendorName}・請求番号=${invoiceNumber ?? "なし"}・金額=${amount ?? "不明"}）。到着経路: メール(${email.gmail_message_id})`);
        skipped.push(dupInv[0].id);
        continue;
      }
    }

    const src = (atts ?? []).find((a: any) => f.source_hint && String(a.file_name).includes(String(f.source_hint))) ?? fresh[0];
    const row: Record<string, unknown> = {
      email_id: first ? emailId : null,   // invoices.email_id は1メール1件のunique。2件目以降はNULL（元メールは source_message_id で辿れる）
      attachment_id: src?.id ?? null, source_attachment_id: src?.id ?? null,
      source_message_id: email.gmail_message_id ?? null, received_at: email.received_at ?? null,
      vendor_name: vendorName, invoice_number: invoiceNumber, amount, due_date: dueDate,
      vendor_id: v?.id ?? null, corporation_id: corporationId,
      invoice_status: "draft", intake_source: "email_auto", biz_key: bizKey,
      auto_ocr: f,   // 読み取り結果（振込先など）。Phase6の検算・口座照合で使う
    };
    const { data: ins, error: insErr } = await db.from("invoices").insert(row).select("id").maybeSingle();
    if (insErr) {
      if (String(insErr.code) === "23505") { skipped.push("(同時実行で既に作成済み)"); continue; }
      await logAudit(db, emailId, "auto_invoice_error", "下書きの作成に失敗: " + insErr.message.slice(0, 200));
      continue;
    }
    first = false;
    created.push(ins!.id as string);
    // Phase3: 作成した下書きの明細行を読み取る（時間がかかるため待たずに別Functionへ依頼。失敗しても下書きは残る）
    const kick = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/invoice-lines-ocr`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
      body: JSON.stringify({ secret, invoice_id: ins!.id }),
    }).catch((e) => console.error("明細OCRの依頼に失敗: " + e));
    const er = (globalThis as any).EdgeRuntime;
    if (er?.waitUntil) er.waitUntil(kick);
    await logAudit(db, emailId, "auto_invoice_created",
      `自動で下書きを作成（取引先=${vendorName ?? "不明"}${v ? "・登録済み" : "・未登録/未確定"}／請求番号=${invoiceNumber ?? "なし"}／金額=${amount ?? "不明"}／期限=${dueDate ?? "不明"}）`,
      { invoice_id: ins!.id, vendor_id: v?.id ?? null, corporation_id: corporationId });
  }
  await db.from("invoice_emails").update({
    auto_invoice_at: nowIso,
    auto_invoice_note: `下書き${created.length}件作成／重複スキップ${skipped.length}件`,
  }).eq("id", emailId);
  // 2026-11-19: 請求書を自動で作った時点で、メールは「自動処理済み」にする（請求書側が要対応で止まっていても、続きは「請求書」タブで行う。
  // メールを未処理のまま残すと、同じ請求書をメールから二重に処理してしまう＝ユーザー報告）。未処理・既読のメールだけ対象（処理中・完了・対象外は触らない）。
  if (created.length > 0) {
    await db.from("invoice_emails").update({
      mail_status: "completed", completed_at: nowIso,
      completion_note: "自動処理: 請求書を自動作成（要対応で止まっている場合は「請求書」タブで対応）",
    }).eq("id", emailId).in("mail_status", ["unread", "read"]);
  }
  return { email_id: emailId, status: "created", created, skipped_duplicates: skipped.length };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "JSONの読み取りに失敗しました" }, 400); }

  const db = svc();
  const { data: secretRow, error: secretErr } = await db.from("app_secrets").select("value").eq("key", "invoice_intake_secret").maybeSingle();
  if (secretErr) return json({ error: "シークレット確認に失敗しました: " + secretErr.message }, 500);
  // 2026-10-14: アップロード入口（process_invoice）だけは、ログインユーザー（invoice_can_access）でも呼べる
  // 2026-10-21: 画面の「請求書を自動作成」（メールに請求書が1件も無いとき）。ログインユーザー（invoice_can_access）で呼べる。自動分類が「請求書(添付あり)」でなくても、人が請求書メールとして処理中のものは作成する
  if (body?.action === "process_email_manual" && !(secretRow?.value && body?.secret === secretRow.value)) {
    const uc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: ok } = await uc.rpc("invoice_can_access");
    if (ok !== true) return json({ error: "権限がありません" }, 403);
    if (!body?.email_id) return json({ error: "email_id が必要です" }, 400);
    const { data: vis } = await uc.from("invoice_emails").select("id").eq("id", body.email_id).maybeSingle();
    if (!vis) return json({ error: "対象が見つからないか権限がありません" }, 403);
    try { return json({ success: true, result: await processEmail(db, body.email_id, secretRow!.value, { force: true }) }); }
    catch (e) { return json({ error: "処理中にエラー: " + String((e as Error)?.message ?? e) }, 500); }
  }
  if (body?.action === "process_invoice" && !(secretRow?.value && body?.secret === secretRow.value)) {
    const uc = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: ok } = await uc.rpc("invoice_can_access");
    if (ok !== true) return json({ error: "権限がありません" }, 403);
    if (!body?.invoice_id) return json({ error: "invoice_id が必要です" }, 400);
    const { data: vis } = await uc.from("invoices").select("id").eq("id", body.invoice_id).maybeSingle();
    if (!vis) return json({ error: "対象が見つからないか権限がありません" }, 403);
    try { return json({ success: true, result: await processUploadedInvoice(db, body.invoice_id, secretRow!.value) }); }
    catch (e) { return json({ error: "処理中にエラー: " + String((e as Error)?.message ?? e) }, 500); }
  }
  if (!secretRow?.value || body?.secret !== secretRow.value) return json({ error: "認証エラー" }, 401);

  try {
    if (body?.action === "scan") {
      const since = body.since ? new Date(body.since).toISOString() : new Date(Date.now() - 48 * 3600e3).toISOString();
      const limit = Math.min(Number(body.limit) || 10, 30);
      const { data: mails, error } = await db.from("invoice_emails").select("id")
        .eq("auto_category", "invoice_attachment").is("auto_invoice_at", null).gte("received_at", since)
        .order("received_at", { ascending: true }).limit(limit);
      if (error) return json({ error: "取得に失敗しました: " + error.message }, 500);
      const results = [];
      for (const m of mails ?? []) results.push(await processEmail(db, m.id as string, body.secret, { dryRun: !!body.dry_run }));
      return json({ success: true, dry_run: !!body.dry_run, processed: results.length, results });
    }
    if (body?.action === "process_invoice") { if (!body?.invoice_id) return json({ error: "invoice_id が必要です" }, 400); return json({ success: true, result: await processUploadedInvoice(db, body.invoice_id, body.secret) }); }
    if (!body?.email_id) return json({ error: "email_id が必要です" }, 400);
    return json({ success: true, result: await processEmail(db, body.email_id, body.secret) });
  } catch (e) {
    return json({ error: "処理中にエラー: " + String((e as Error)?.message ?? e) }, 500);
  }
});
