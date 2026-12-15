// =============================================================
// settle-pl-check — 精算書とPLの毎朝の検算（2026-12-15・担当C・再発防止C案）
// 読み取り専用。DBにもPLにも精算書にも書き込まない。Slackに「件数だけ」（金額は出さない）を送る。
// 見るもの（「精算書→PL」の道を使う店 × 取込起点月〜今月）:
//   A 科目が空の経費行（振込済みの月）… PLに入らない原因
//   B 精算書の経費合計（窓口 sd_apiCategorizedLines）とPLの「自動｜精算書」合計のずれ
//   C 二重の疑い … PLの手入力が、精算書の科目別合計と同額（±1円）
// 呼び方: POST {op:"run", dry?:true, weekly?:boolean}  認証: x-notify-secret か service_role（google-reviews-fetch と同じ）
//   dry:true は Slack に送らず結果のJSONだけ返す。
// 通知先: channel_key=hq.keiri_kanshi（#本部-経理監視）。異常が無いときは送らない（週1回=月曜だけ「異常なし」1行）。
// =============================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { slackPostThread } from "../_shared/slack.ts";

const CH = "hq.keiri_kanshi";
const SEISAN_API_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/seisan-api`;
const TOL = 10;            // 円。1円丸め差などを無視する
const MAX_CALLS = 80;      // 窓口を呼ぶ上限（1回の実行）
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
const monthsFrom = (from: string, to: string) => {
  const r: string[] = []; let [y, m] = from.split("-").map(Number);
  while (`${y}-${String(m).padStart(2, "0")}` <= to) { r.push(`${y}-${String(m).padStart(2, "0")}`); m++; if (m > 12) { m = 1; y++; } }
  return r;
};

async function run(sb: any) {
  const token = Deno.env.get("PL_SYNC_TOKEN") ?? "";
  if (!token) throw new Error("PL_SYNC_TOKENが未設定です");
  const { data: sec } = await sb.from("app_secrets").select("value").eq("key", "pl_seisan_direct_from").maybeSingle();
  const from = String(sec?.value ?? "").trim();
  if (!/^\d{4}-\d{2}$/.test(from)) return { ok: true, skipped: "取込起点月が未設定", findings: [] };
  const nowYm = jstNow().toISOString().slice(0, 7);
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

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST のみ" }, 405);
  if (!authorized(req)) return json({ ok: false, error: "unauthorized" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  try {
    const r: any = await run(sb);
    if (body?.dry === true) return json({ ...r, dry: true });
    const today = jstNow(); const ymd = today.toISOString().slice(0, 10);
    const f = r.findings ?? [];
    if (f.length) {
      const sum = (k: "blank" | "gap" | "dup") => f.filter((x: any) => k === "gap" ? x.gap : x[k] > 0).length;
      const parent = `🔎 精算書とPLの検算: 要確認 ${f.length}件（科目が空 ${sum("blank")}／合計のずれ ${sum("gap")}／二重の疑い ${sum("dup")}）`;
      const detail = f.map((x: any) => `・${x.store} ${x.month}: ${[x.blank ? `科目が空${x.blank}行` : "", x.gap ? "精算書とPLの合計がずれ" : "", x.dup ? `手入力と同額${x.dup}件` : ""].filter(Boolean).join("／")}`).join("\n");
      await slackPostThread(sb, CH, parent, detail, { source: "settle-pl-check", event: "settle_pl_check", dedupe_key: `settle-pl-check:${ymd}` });
    } else if (today.getUTCDay() === 1 && body?.weekly !== false) {
      await slackPostThread(sb, CH, `🔎 精算書とPLの検算: 異常なし（${r.months}か月×${r.stores}店）`, "", { source: "settle-pl-check", event: "settle_pl_check", dedupe_key: `settle-pl-check:${ymd}` });
    }
    return json({ ...r, notified: f.length > 0 });
  } catch (e) {
    const msg = String(e).slice(0, 200);
    try { await slackPostThread(sb, CH, `⚠️ 精算書とPLの検算が失敗しました`, msg, { source: "settle-pl-check", event: "settle_pl_check_error", dedupe_key: `settle-pl-check-err:${jstNow().toISOString().slice(0, 10)}` }); } catch { /* 通知失敗で止めない */ }
    return json({ ok: false, error: msg }, 500);
  }
});
