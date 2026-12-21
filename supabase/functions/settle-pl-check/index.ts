// =============================================================
// settle-pl-check — 精算書とPLの毎朝の検算（2026-12-15・担当C・再発防止C案）
// 読み取り専用。DBにもPLにも精算書にも書き込まない。Slackに「件数だけ」（金額は出さない）を送る。
// 見るもの（「精算書→PL」の道を使う店 × 取込起点月〜今月）:
//   A 科目が空の経費行（振込済みの月）… PLに入らない原因
//   B 精算書の経費合計（窓口 sd_apiCategorizedLines）とPLの「自動｜精算書」合計のずれ
//   C 二重の疑い … PLの手入力が、精算書の科目別合計と同額（±1円）
// 呼び方: POST {op:"run", dry?:true, weekly?:boolean}  認証: x-notify-secret か service_role（google-reviews-fetch と同じ）
//   dry:true は Slack に送らず結果のJSONだけ返す。
// 2026-12-21 追加（担当C）: 漏れの見張り（検算 run() とは別々に動かす。片方が失敗してももう片方は止めない）。
//   DB関数 settle_missing_invoices()（精算書に入るはずなのに入っていない請求書）と settle_issued_without_invoice()（発行したのに請求書の行が無い店×月）。読み取り専用・金額は通知に出さない。
//   知らせ方: 新しく見つかった1件ごとに1回（1件ごとの鍵。一覧が減っても再通知しない）／毎月15日以降は「前の月の分で、まだ発行していない店の漏れ」だけ毎朝。除外中・承認前は出さない。失敗は漏れの有無と関係なく別に知らせる。
// 通知先: channel_key=hq.keiri_kanshi（#本部-経理監視）。異常が無いときは送らない（週1回=月曜だけ「異常なし」1行）。
// =============================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { slackPostThread } from "../_shared/slack.ts";

const CH = "hq.keiri_kanshi";
const PORTAL = "https://mirai-oss.github.io/ns-portal/";
const SEISAN_API_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/seisan-api`;
const TOL = 10;            // 円。1円丸め差などを無視する
const MAX_CALLS = 80;      // 窓口を呼ぶ上限（1回の実行）
const RECENT_MONTHS = 6;   // 検算で見る月は直近これだけ（月が増えても呼び出し数が増え続けない。6か月×13店=78回まで）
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
const jstNow = () => new Date(Date.now() + 9 * 3600 * 1000);
async function seisanCall(fn: string, args: unknown[]): Promise<any> {
  const res = await fetch(SEISAN_API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ fn, args }), signal: AbortSignal.timeout(30000) });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.ok) throw new Error(`${fn} 失敗(HTTP ${res.status})`);
  return j.result;
}
async function fetchAll(q: (f: number, t: number) => any): Promise<any[]> {
  const out: any[] = [];
  for (let f = 0; ; f += 1000) {
    const { data, error } = await q(f, f + 999);
    if (error) throw new Error("読み取り失敗: " + error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
const shiftYm = (ym: string, d: number) => { const [y, m] = ym.split("-").map(Number); const t = y * 12 + (m - 1) + d; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`; };
const monthsFrom = (from: string, to: string) => {
  const r: string[] = []; let [y, m] = from.split("-").map(Number);
  while (`${y}-${String(m).padStart(2, "0")}` <= to) { r.push(`${y}-${String(m).padStart(2, "0")}`); m++; if (m > 12) { m = 1; y++; } }
  return r;
};

async function run(sb: any) {
  const token = Deno.env.get("PL_SYNC_TOKEN") ?? "";
  if (!token) throw new Error("PL_SYNC_TOKENが未設定です");
  const { data: sec } = await sb.from("app_secrets").select("value").eq("key", "pl_seisan_direct_from").maybeSingle();
  const fromCfg = String(sec?.value ?? "").trim();
  if (!/^\d{4}-\d{2}$/.test(fromCfg)) return { ok: true, skipped: "取込起点月が未設定", findings: [] };
  const nowYm = jstNow().toISOString().slice(0, 7);
  // 2026-12-21: 窓口の呼び出しが月ごとに増えて上限(MAX_CALLS)を超えないよう、見るのは直近 RECENT_MONTHS か月まで（起点月より前は元から見ない）
  const recentFrom = shiftYm(nowYm, -(RECENT_MONTHS - 1));
  const from = fromCfg > recentFrom ? fromCfg : recentFrom;
  const months = monthsFrom(from, nowYm);
  const [ss, st] = await Promise.all([
    sb.from("settle_stores").select("name,store_key,store_id"),
    sb.from("stores").select("id,name,seisan_pl_categories_target"),
  ]);
  if (ss.error || st.error) throw new Error("店舗の読み取りに失敗");
  const target = new Set<string>((st.data ?? []).filter((x: any) => x.seisan_pl_categories_target).map((x: any) => x.id));
  const stores = (ss.data ?? []).filter((x: any) => x.store_id && target.has(x.store_id));
  if (months.length * stores.length > MAX_CALLS) throw new Error(`窓口の呼び出しが多すぎます（${months.length}か月×${stores.length}店）`);

  const sids = stores.map((s: any) => s.store_id);
  const [plRows, lineRows, daily] = await Promise.all([
    fetchAll((f, t) => sb.from("pl_entries").select("year_month,store_id,item,amount,source").is("deleted_at", null).in("store_id", sids).gte("year_month", from).order("id").range(f, t)),
    fetchAll((f, t) => sb.from("settle_lines").select("store_key,month,kubun,item,account,deleted_at").is("deleted_at", null).gte("month", from).order("id").range(f, t)),
    fetchAll((f, t) => sb.from("kd_pl_monthly_summary").select("store_id,year_month,cost_auto").in("store_id", sids).gte("year_month", from).gt("cost_auto", 0).range(f, t)),
  ]);
  const dailySet = new Set<string>(daily.map((x: any) => `${x.year_month}|${x.store_id}`));
  const findings: { store: string; month: string; blank: number; gap: boolean; dup: number }[] = [];
  let calls = 0, callErrors = 0; const errSamples: string[] = [];
  for (const ym of months) {
    const res: { s: any; r: any; err: boolean }[] = [];
    for (const s of stores) {   // 窓口の呼び出し制限に当たらないよう、1件ずつ・間を空けて呼ぶ（制限に当たったら2回まで待って再試行）
      calls++;
      let got: any = null, failed = true;
      for (let t = 0; t < 4 && failed; t++) {
        try { got = await seisanCall("sd_apiCategorizedLines", [token, s.name, ym]); failed = false; }
        catch (e) { if (t === 3) { callErrors++; if (errSamples.length < 6) errSamples.push(`${ym} ${String(e).slice(0, 80)}`); } else await new Promise((rs) => setTimeout(rs, 4000)); }
      }
      res.push({ s, r: got, err: failed });
      await new Promise((rs) => setTimeout(rs, 400));
    }
    for (const { s, r, err } of res) {
      if (err || !(r?.found === true && r?.paid === true && Array.isArray(r?.lines))) continue; // 未振込・店舗なし・取得失敗は見ない
      const skipPurchase = dailySet.has(`${ym}|${s.store_id}`);   // 日次取込の仕入がある店×月は、PL取込が仕入高を飛ばす場合があるため仕入高は比べない
      const isP = (a: string) => /^仕入/.test(String(a ?? ""));
      const exp = r.lines.filter((l: any) => !(skipPurchase && isP(l.account)));
      const expSum = exp.reduce((a: number, l: any) => a + Number(l.amountEx || 0), 0);
      const mine = plRows.filter((p: any) => p.year_month === ym && p.store_id === s.store_id);
      const auto = mine.filter((p: any) => p.source === "自動｜精算書" && !(skipPurchase && isP(p.item)));
      const plSum = auto.reduce((a: number, p: any) => a + Number(p.amount || 0), 0);
      const blank = lineRows.filter((l: any) => l.store_key === s.store_key && l.month === ym && l.kubun === "変動費" && !String(l.account ?? "").trim()).length;
      // C: PLの手入力が、精算書の科目別合計と同額（±1円・1,000円以上）
      const manual = mine.filter((p: any) => p.source === "手入力" && Number(p.amount) >= 1000);
      let dup = 0;
      for (const l of exp) if (Number(l.amountEx) >= 1000 && manual.some((p: any) => {   // 税抜と同額、または税込（×1.1・×1.08）と同額
        const a = Number(p.amount), e = Number(l.amountEx);
        return Math.abs(a - e) <= 1 || Math.abs(a - e * 1.1) <= 2 || Math.abs(a - e * 1.08) <= 2;
      })) dup++;
      const gap = Math.abs(expSum - plSum) > TOL;
      if (blank || gap || dup) findings.push({ store: s.name, month: ym, blank, gap, dup });
    }
  }
  if (calls && callErrors === calls) throw new Error("精算の窓口がすべて失敗しました");
  return { ok: true, from, months: months.length, stores: stores.length, calls, callErrors, errSamples, findings };
}

// ---- 漏れの見張り（2026-12-21）: 純粋な部分（試験しやすいよう外に出す）----
export type MissRow = { store_name: string; ym: string; vendor: string; account: string; amount_gross: string; state: string; invoice_short: string; issued: string };
export type IssuedRow = { store: string; month: string; state: string };
export function prevYm(today: Date): string {            // today は JST 換算済みの Date（UTC のゲッターで読む）
  const y = today.getUTCFullYear(), m = today.getUTCMonth();   // m: 0-11（今月）
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, "0")}`;
}
export function sigOf(lines: string[]): string {          // 一覧の組み合わせの短い指紋（同じ一覧＝同じ鍵＝1回だけ）
  const s = lines.slice().sort().join("|");
  let h = 7; for (const c of new TextEncoder().encode(s)) h = (h * 31 + c) >>> 0;
  return h.toString(16);
}
export function planWatch(today: Date, miss: MissRow[], issuedNo: IssuedRow[], errs: string[]) {
  const ymd = today.toISOString().slice(0, 10);
  const leaks = miss.filter((x) => x.state === "漏れ");                     // 除外中・承認前は出さない（人が決めたもの／まだ承認前）
  const leakLines = leaks.map((x) => `・${x.store_name} ${x.ym}｜${x.vendor}｜漏れ${x.issued === "true" ? "（発行済み）" : "（発行前）"}｜請求書 ${x.invoice_short}`);
  const issuedLines = issuedNo.map((x) => `・${x.store} ${x.month}｜${x.state === "型なし" ? "仕訳の型が未登録" : "請求書の行ができていない"}`);
  const lines = [...leakLines, ...issuedLines];
  const posts: { parent: string; detail: string; key: string; event: string }[] = [];
  if (lines.length) {
    const pm = prevYm(today);
    const daily = leaks.filter((x) => x.ym === pm && x.issued !== "true");   // 毎朝の対象: 前の月の分で、その店がまだ発行していないもの
    const detail = lines.join("\n") + `\n▶ ${PORTAL}invoices.html`;
    if (today.getUTCDate() >= 15 && daily.length) {
      posts.push({ parent: `🧾 精算書に入っていない請求書: 発行前に ${daily.length}件（全体 ${lines.length}件）`, detail, key: `settle-missing-daily:${ymd}`, event: "settle_missing_daily" });
    } else {
      // 1件ごとの鍵: 一覧が減っても再通知されない（増えた分だけ1回ずつ出る）。多いときは先頭10件＋まとめ1通
      const items = [
        ...leaks.map((x, i) => ({ id: `inv:${x.invoice_short}:${x.ym}:${x.store_name}`, line: leakLines[i] })),
        ...issuedNo.map((x, i) => ({ id: `iss:${x.store}:${x.month}:${x.state}`, line: issuedLines[i] })),
      ];
      for (const it of items.slice(0, 10)) posts.push({ parent: `🧾 精算書の漏れ（新しく見つかりました）`, detail: `${it.line}\n▶ ${PORTAL}invoices.html`, key: `settle-missing:${sigOf([it.id])}`, event: "settle_missing" });
      if (items.length > 10) posts.push({ parent: `🧾 精算書の漏れ: ほか ${items.length - 10}件`, detail, key: `settle-missing-more:${ymd}`, event: "settle_missing" });
    }
  }
  if (errs.length) posts.push({ parent: `⚠️ 精算書の漏れの検出が一部失敗しました`, detail: errs.join("\n"), key: `settle-missing-err:${ymd}`, event: "settle_missing_error" });
  return { leaks: leaks.length, issuedNo: issuedNo.length, posts };
}
async function watchMissing(sb: any, today: Date, dry: boolean) {                // 失敗しても throw しない
  const errs: string[] = []; let miss: MissRow[] = []; let issuedNo: IssuedRow[] = [];
  try { const a = await sb.rpc("settle_missing_invoices"); if (a.error) throw new Error(a.error.message); miss = Array.isArray(a.data) ? a.data : []; }
  catch (e) { errs.push(`漏れの検出（請求書）: ${String(e).slice(0, 120)}`); }
  try { const b = await sb.rpc("settle_issued_without_invoice"); if (b.error) throw new Error(b.error.message); issuedNo = Array.isArray(b.data) ? b.data : []; }
  catch (e) { errs.push(`漏れの検出（発行のあと）: ${String(e).slice(0, 120)}`); }
  const plan = planWatch(today, miss, issuedNo, errs);
  if (!dry) for (const p of plan.posts) { try { await slackPostThread(sb, CH, p.parent, p.detail, { source: "settle-pl-check", event: p.event, dedupe_key: p.key }); } catch { /* 通知失敗で止めない */ } }
  return { ...plan, dry, errors: errs, sample: dry ? { miss, issuedNo } : undefined };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST のみ" }, 405);
  if (!authorized(req)) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const today = jstNow(); const ymd = today.toISOString().slice(0, 10);
  const dry = body?.dry === true;
  // 検算 run() と 漏れの見張り は別々に動かす（片方が失敗してももう片方は止めない）
  // 漏れの見張りを先に動かす（検算 run() は1分近くかかり、時間切れで落ちても見張りは済んでいる）
  const watch = await watchMissing(sb, today, dry);
  let r: any = null; let runErr = "";
  try { r = await run(sb); } catch (e) { runErr = String(e).slice(0, 200); }
  if (dry) return json({ ...(r ?? { ok: false }), runError: runErr || undefined, watch, dry: true });
  if (r) {
    const f = r.findings ?? [];
    if (f.length) {
      const sum = (k: "blank" | "gap" | "dup") => f.filter((x: any) => k === "gap" ? x.gap : x[k] > 0).length;
      const parent = `🔎 精算書とPLの検算: 要確認 ${f.length}件（科目が空 ${sum("blank")}／合計のずれ ${sum("gap")}／二重の疑い ${sum("dup")}）`;
      const detail = f.map((x: any) => `・${x.store} ${x.month}: ${[x.blank ? `科目が空${x.blank}行` : "", x.gap ? "精算書とPLの合計がずれ" : "", x.dup ? `手入力と同額${x.dup}件` : ""].filter(Boolean).join("／")}`).join("\n");
      await slackPostThread(sb, CH, parent, detail, { source: "settle-pl-check", event: "settle_pl_check", dedupe_key: `settle-pl-check:${ymd}` });
    } else if (today.getUTCDay() === 1 && body?.weekly !== false && watch.leaks === 0 && watch.issuedNo === 0 && !watch.errors.length) {
      await slackPostThread(sb, CH, `🔎 精算書とPLの検算: 異常なし（${r.months}か月×${r.stores}店）`, "", { source: "settle-pl-check", event: "settle_pl_check", dedupe_key: `settle-pl-check:${ymd}` });
    }
    return json({ ...r, notified: f.length > 0, watch: { leaks: watch.leaks, issuedNo: watch.issuedNo, posts: watch.posts.length, errors: watch.errors } });
  }
  try { await slackPostThread(sb, CH, `⚠️ 精算書とPLの検算が失敗しました`, runErr, { source: "settle-pl-check", event: "settle_pl_check_error", dedupe_key: `settle-pl-check-err:${ymd}` }); } catch { /* 通知失敗で止めない */ }
  return json({ ok: false, error: runErr, watch: { leaks: watch.leaks, issuedNo: watch.issuedNo, posts: watch.posts.length, errors: watch.errors } }, 500);
});
