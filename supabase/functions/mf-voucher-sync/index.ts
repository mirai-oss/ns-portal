// 仕訳登録済みの「売上入金」に、あとから付いた添付(PDF)をマネーフォワードの仕訳へ送る（2026-12-22 新規・社長承認）。
//
// 背景: 画面の仕訳登録(mf-journal create_standalone)は、登録の時点で付いている添付だけを送る。Uber Eats の明細PDFは
//   入金の確認後・翌月6日以降に付くため、先に仕訳した分はマネーフォワードに付かなかった。mf-journal は変えず、送るだけの関数を分ける。
//
// 呼び出し: ns-daily-import の ubereats-attach だけ（service_role キー）。画面からは呼べない。
//   POST { items: [{ receivable_id, attachment_ids: [..], skip_if_has_vouchers? }], dry_run? }
// 安全の決め:
//   ・対象は Uber Eats の売上入金（source_table='delivery_orders'・source_name='Uber Eats'）で仕訳登録済みの行だけ
//   ・その行の PDF の添付だけ。送ったものは mf_sync_logs(action='receivable_voucher_attach') に記録し、同じファイルは二度送らない
//   ・仕訳より前に付いていた添付は登録の時に送られているので送らない（ただし MF 側の証憑が0件なら送る）
//   ・仕訳・金額・売上入金の行は変更しない。MF へは仕訳の取得と証憑の追加だけ
import { createClient } from "npm:@supabase/supabase-js@2";
import { getValidAccessToken, mfFetch } from "../_shared/mf.ts";

const ACTION = "receivable_voucher_attach";
const MAX_ITEMS = 20;
const MAX_FILES = 5;                       // 仕訳登録の画面と同じ上限
const MAX_BYTES = 15 * 1024 * 1024;

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const URL_ = () => Deno.env.get("SUPABASE_URL")!;
const svc = () => createClient(URL_(), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// service_role のキーで呼ばれたかを確かめる。キーの中身を見るだけでは偽れるので、
// そのキーで service_role しか読めない表(mf_oauth_tokens・RLSで他は読めない)が読めることまで確認する。
async function isServiceCaller(req: Request): Promise<boolean> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  try {
    const claim = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (claim?.role !== "service_role") return false;
  } catch {
    return false;
  }
  const { data, error } = await createClient(URL_(), token).from("mf_oauth_tokens").select("id").limit(1);
  return !error && (data?.length ?? 0) > 0;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// deno-lint-ignore no-explicit-any
async function handleItem(db: any, item: any, dryRun: boolean) {
  const id = String(item?.receivable_id ?? "");
  const ids: string[] = Array.isArray(item?.attachment_ids) ? item.attachment_ids.map(String) : [];
  const out: Record<string, unknown> = { receivable_id: id, journal_number: null, sent: [], skipped: null, existing_vouchers: null };
  if (!id || !ids.length) return { ...out, error: "receivable_id と attachment_ids が必要です" };

  const { data: row, error: rowErr } = await db.from("ar_receivables")
    .select("id, source_table, source_name, mf_journal_id, mf_journal_number, mf_journal_created_at, linked_invoice_id").eq("id", id).maybeSingle();
  if (rowErr) return { ...out, error: "売上入金の読み取りに失敗: " + rowErr.message };
  if (!row) return { ...out, error: "売上入金の行がありません" };
  out.journal_number = row.mf_journal_number;
  if (row.source_table !== "delivery_orders" || row.source_name !== "Uber Eats") return { ...out, error: "Uber Eats の売上入金ではありません" };
  if (!row.mf_journal_id) return { ...out, skipped: "仕訳未登録（登録の時に画面から送られます）" };

  const { data: atts, error: attErr } = await db.from("ar_receivable_attachments")
    .select("id, file_name, mime_type, storage_path, file_hash, size_bytes, created_at").eq("receivable_id", id).in("id", ids).order("created_at");
  if (attErr) return { ...out, error: "添付の読み取りに失敗: " + attErr.message };
  const { data: logs, error: logErr } = await db.from("mf_sync_logs").select("detail").eq("action", ACTION).eq("detail->>journal_id", row.mf_journal_id);
  if (logErr) return { ...out, error: "送信記録の読み取りに失敗: " + logErr.message };   // 読めないまま送らない（二重添付を避ける）
  // deno-lint-ignore no-explicit-any
  const done = new Set<string>((logs ?? []).flatMap((l: any) => l.detail?.file_hashes ?? []));
  // deno-lint-ignore no-explicit-any
  const pending = (atts ?? []).filter((a: any) => a.mime_type === "application/pdf" && a.file_hash && !done.has(a.file_hash) && (a.size_bytes ?? 0) <= MAX_BYTES);
  if (!pending.length) return { ...out, skipped: "送るものがありません（送信済み）" };

  let tenantId = "default";
  if (row.linked_invoice_id) {
    const { data: inv } = await db.from("invoices").select("mf_tenant_id").eq("id", row.linked_invoice_id).maybeSingle();
    if (inv?.mf_tenant_id) tenantId = inv.mf_tenant_id;
  }
  const { accessToken } = await getValidAccessToken(tenantId);
  // マネーフォワードのIDはパーセントエンコード済みで返るため、そのままパスに埋め込む（mf-journal get_journal と同じ）
  const jres = await mfFetch(`/api/v3/journals/${row.mf_journal_id}`, accessToken);
  const jdata = await jres.json().catch(() => ({}));
  if (!jres.ok) return { ...out, error: `マネーフォワードの仕訳を取得できません（status ${jres.status}）` };
  const existing = Array.isArray(jdata?.journal?.voucher_file_ids) ? jdata.journal.voucher_file_ids.length : null;
  out.existing_vouchers = existing;
  if (item.skip_if_has_vouchers && !done.size && existing) return { ...out, skipped: "この仕訳にはもう添付があります（手で付けた分とみなして送りません）" };

  // deno-lint-ignore no-explicit-any
  const send = pending.filter((a: any) => existing === 0 || String(a.created_at) > String(row.mf_journal_created_at ?? "")).slice(0, MAX_FILES);
  if (!send.length) return { ...out, skipped: "仕訳の登録より前の添付です（登録の時に送られています）" };
  // deno-lint-ignore no-explicit-any
  const names = send.map((a: any) => a.file_name);
  if (dryRun) return { ...out, would_send: names };

  const files: { file_name: string; file_data: string }[] = [];
  for (const a of send) {
    const { data: blob, error: dlErr } = await db.storage.from("invoice-files").download(a.storage_path);
    if (dlErr || !blob) return { ...out, error: "添付ファイルを取り出せません: " + a.file_name };
    files.push({ file_name: String(a.file_name).slice(0, 255), file_data: toBase64(new Uint8Array(await blob.arrayBuffer())) });
  }
  const vres = await mfFetch("/api/v3/vouchers", accessToken, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ journal_id: row.mf_journal_id, voucher_files: files }),
  });
  const vdata = await vres.json().catch(() => ({}));
  if (!vres.ok) return { ...out, error: `マネーフォワードへの添付に失敗（status ${vres.status}: ${JSON.stringify(vdata).slice(0, 200)}）` };
  const { error: insErr } = await db.from("mf_sync_logs").insert({
    action: ACTION, actor_type: "system",
    // deno-lint-ignore no-explicit-any
    detail: { receivable_id: id, journal_id: row.mf_journal_id, journal_number: row.mf_journal_number, file_names: names, file_hashes: send.map((a: any) => a.file_hash) },
  });
  return { ...out, sent: names, ...(insErr ? { error: "添付はできましたが、送信の記録に失敗しました（もう一度実行すると二重になります）: " + insErr.message } : {}) };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  if (!(await isServiceCaller(req))) return json({ error: "権限がありません" }, 403);
  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "JSONの読み取りに失敗しました" }, 400); }
  const items = Array.isArray(body?.items) ? body.items : [];
  if (!items.length || items.length > MAX_ITEMS) return json({ error: `items は1〜${MAX_ITEMS}件で指定してください` }, 400);
  const db = svc();
  const results = [];
  for (const item of items) {   // 1件ずつ（MFのトークン更新が重ならないように）
    try {
      results.push(await handleItem(db, item, body?.dry_run === true));
    } catch (e) {
      results.push({ receivable_id: item?.receivable_id ?? null, sent: [], error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }
  return json({ success: true, results });
});
