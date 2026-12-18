// =============================================================
// mf-journal-report — MFの仕訳を「読むだけ」で集計する道具（2026-12-18・担当C・社長OK「MFを読むだけの道具を作る」）
// 目的: 本社の家賃（地代家賃系）と役員報酬が、MFにどう入っているか（月別の件数・部門・取引先の種類・毎月同額か）を知る。
// 安全:
//   ・MFへ書き込む処理は持たない（GET /api/v3/journals だけ）。摘要・取引先名は保存しない。月ごとの合計金額は結果の表（DB・非公開）にだけ保存し、Edgeの返り値・ログには金額を出さない。
//   ・呼べるのはサーバー側だけ: x-notify-secret（NOTIFY_SLACK_SECRET）か service_role。それ以外は401。verify_jwt=false（DBの定期用関数 pg_net から呼ぶため。認証はこの秘密のヘッダ）。
//   ・MFのトークンは Edge の中（_shared/mf.ts の getValidAccessToken）だけで使い、返さない・書かない（期限切れのときだけ、いつもの更新が mf_oauth_tokens に書く）。
//   ・結果は mf_journal_report_results に書く（RLSあり・anon/authenticatedは読み書き不可）。
// 結果の表の中身: テナント×科目×補助科目×部門×月 ごとの 件数・借方（または貸方）の合計・取引先の種類の数、と 科目×部門ごとの 月数・同額か。
// 呼び方: POST {op:"run", tenants?:["nstyle",...], from?:"2026-08-01", dry?:true}  dry:true は「何をどこから取るか」だけ返す（MFにも触れない）。
// =============================================================
import { createClient } from "npm:@supabase/supabase-js@2";
import { getValidAccessToken, mfFetch } from "../_shared/mf.ts";
import { aggregate, summarize } from "./aggregate.ts";

const DEFAULT_TENANTS = ["nstyle", "livegate", "default", "sk"];
const FISCAL_START: Record<string, number> = { default: 4, nstyle: 8, sk: 3, livegate: 11 };   // mf-journal と同じ（会計期間をまたぐとMFがエラーにするため）
const PER_PAGE = 500, MAX_PAGES = 30, SLEEP_MS = 400;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0; for (let i = 0; i < ea.length; i++) d |= ea[i] ^ eb[i];
  return d === 0;
}
function authorized(req: Request): boolean {
  const secret = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
  const given = (req.headers.get("x-notify-secret") ?? "").trim();
  if (secret.length >= 16 && given && safeEqual(secret, given)) return true;
  const auth = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const sr = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
  return sr.length >= 16 && !!auth && safeEqual(auth, sr);
}
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const jstToday = () => new Date(Date.now() + 9 * 3600 * 1000);

// 取る範囲（会計期間ごとに分ける）: [今期の開始 or from の遅いほう, 今日]、from が今期より前なら [from, 今期開始の前日] も（前期）
export function planRanges(tenant: string, from: string, today: Date): [string, string][] {
  const sm = FISCAL_START[tenant] ?? 4;
  const y = today.getUTCMonth() + 1 >= sm ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
  const cur = `${y}-${String(sm).padStart(2, "0")}-01`;
  const out: [string, string][] = [[from > cur ? from : cur, ymd(today)]];
  if (from < cur) { const prevEnd = new Date(Date.parse(cur + "T00:00:00Z") - 86400000); out.push([from, ymd(prevEnd)]); }
  return out;
}

async function scanTenant(tenant: string, ranges: [string, string][]) {
  const { accessToken } = await getValidAccessToken(tenant);
  const all: any[] = []; const notes: string[] = []; let pages = 0;
  for (const [s, e] of ranges) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await mfFetch(`/api/v3/journals?start_date=${s}&end_date=${e}&per_page=${PER_PAGE}&page=${page}`, accessToken);
      if (!res.ok) { notes.push(`${s}〜${e} p${page}: HTTP ${res.status}`); break; }   // 本文は残さない
      const data = await res.json().catch(() => ({}));
      const js: any[] = data?.journals ?? [];
      all.push(...js); pages++;
      if (js.length < PER_PAGE) break;
      if (page === MAX_PAGES) notes.push(`${s}〜${e}: ${MAX_PAGES}ページで打ち切り`);
      await new Promise((r) => setTimeout(r, SLEEP_MS));
    }
  }
  return { journals: all, pages, notes };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST のみ" }, 405);
  if (!authorized(req)) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = {}; try { body = await req.json(); } catch { body = {}; }
  const tenants: string[] = (Array.isArray(body?.tenants) && body.tenants.length ? body.tenants : DEFAULT_TENANTS).map(String).filter((t) => /^[a-z0-9_-]{1,20}$/i.test(t));
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.from ?? "")) ? String(body.from) : "2026-08-01";
  const plan = tenants.map((t) => ({ tenant: t, ranges: planRanges(t, from, jstToday()) }));
  if (body?.dry === true) return json({ ok: true, dry: true, plan, reads: "GET /api/v3/journals のみ（書き込みなし）", returns: "件数・月・部門・取引先の種類・同額か のみ" });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const runId = crypto.randomUUID(); const summary: any[] = [];
  for (const p of plan) {
    try {
      const { journals, pages, notes } = await scanTenant(p.tenant, p.ranges);
      const agg = aggregate(journals);
      const payload = { ranges: p.ranges, journals_scanned: journals.length, pages, notes, branches_scanned: agg.branches_scanned, items: agg.items, series: agg.series, exec_lines: agg.exec_lines };
      const { error } = await sb.from("mf_journal_report_results").insert({ run_id: runId, tenant_id: p.tenant, payload });
      if (error) throw new Error("保存に失敗: " + error.message);
      summary.push(summarize(p.tenant, journals.length, agg));
    } catch (e) {
      const msg = String(e).slice(0, 160);
      await sb.from("mf_journal_report_results").insert({ run_id: runId, tenant_id: p.tenant, payload: { error: msg } });
      summary.push({ tenant: p.tenant, ok: false, error: msg });
    }
  }
  return json({ ok: true, run_id: runId, summary });
});
