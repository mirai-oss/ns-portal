// W2③④+W3①+ラウンド6§1: kd_サマリ系の日次/毎時/月次リフレッシュジョブ（レーンP専任・service_role限定）
// docs/設計書_表示集計層kdと高速化実行計画_2026-09-02.md §3/§6/§10.1/§10.2-1
// docs/実装指示書_ラウンド6_2026-09-18.md §1（kd_pl毎時化・kd_store_monthly=TK-63・ds_sessions掃除）
//
// 呼び出し方: POST { op: 'reservation_daily'|'dashboard_daily'|'home_kpi'|'unresolved_notify'
//                    |'pl_monthly'|'media_monthly'|'deposit_monthly'|'store_monthly'
//                    |'sessions_cleanup' }（service_roleのみ）
//   運用: .github/workflows/keiei-kd-hourly.yml（dashboard_daily・home_kpi・store_monthly・
//        pl_monthly・sessions_cleanupを日中毎時。2026-09-18: pl_monthlyはA-12前倒し切替支援のため
//        日次から毎時に格上げ）
//        .github/workflows/keiei-perflog-daily.yml（reservation_daily・unresolved_notify・
//        media_monthly・deposit_monthlyを日次実行のまま）
//
// 各opの実行内容はkd_sync_runsに記録する（start→success/failed）。画面側（app.js）はkd_sync_runsの
// 最新finished_atが変わった時だけ再取得すればよい設計（§7）。
//
// 【データ出典についての注記・2026-09-03修正】net_sales/guests/parties等はtori-dashboard GASの
// `bqDailyStore`アクション（login必須・labor-allocation-compareと全く同じ呼び出し方=dash_id/dash_pw
// でログイン→token付きで呼ぶ。GASコード自体は無変更）から取得する。
// 【誤りの記録】初版では軽量アクション`bqDailyStoreForSync`（dash-syncが使う、ログイン不要・
// BQ_LOAD_TOKEN認証）を使っていたが、このアクションは[date,store_name,net_sales,cogs,labor_cost_total]
// の5列しか返さない（tori-dashboard/gas/Code.gs:2465 bqDailyStoreForSync()参照）。guests_total/
// parties_total列が存在しないため、実際にはrow[3]=cogsをguestsとして、存在しないrow[12]を
// partiesとして読んでいて0/桁違いの値になっていた（担当AのTK-60報告=kd_dashboard_daily_summaryが
// 空、を受けたレーンPの調査で発覚。あわせて、失敗時にHTTP 200を返してしまいkd_sync_runsの
// failedがGitHub Actions側から見えなくなるバグも同時発見・修正済み）。
import { createClient } from "npm:@supabase/supabase-js@2";
import { slackPost } from "../_shared/slack.ts";
import { plIsBalanceSheet } from "../_shared/pl-guard.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// tori-dashboardのGAS Web App URL（公開リポジトリのapp.jsに同じ値がある。秘密情報ではない。dash-sync/
// labor-allocation-compareと同じ定数）
const DASH_API_URL = "https://script.google.com/macros/s/AKfycbwW0qhyEr0-uQWTaLg7MkQhurHq6wMoaOKL7uCCnI_bgnAsGB5-auqG_dm_Q9uJc3Kc/exec";
const EXCLUDE_ACCOUNTS_TEMP = ["鶏武者 川崎店", "鶏武者 新横浜", "黒霧屋 新横浜"];

function jstToday(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function toDateStr(v: unknown): string | null {
  const s = String(v ?? "").trim();
  const m = s.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}
function num(v: unknown): number {
  const n = Number(String(v ?? "").replace(/[,¥\s]/g, ""));
  return isNaN(n) ? 0 : n;
}

// PostgRESTは1リクエスト最大1000行で「無言に」打ち切る。集計の元データ読み出しは必ずこれでページングして全件読む。
// （2026-10-03: 未ページングのままkd_store_monthly/kd_pl_monthly/kd_deposit_monthlyが日次テーブルを
// 先頭1000行だけで集計していた＝売上・原価・人件費が過少になる欠陥を修正。順序は(period_date,store_id)等
// ユニークな組で固定すること＝ページ間で重複・欠落しない）
async function fetchAll(build: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>, pageSize = 1000, maxRows = 300000): Promise<any[]> {
  const out: any[] = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const { data, error } = await build(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message ?? String(error));
    if (!data || !data.length) break;
    out.push(...data);
    if (data.length < pageSize) break;
  }
  return out;
}

// 洗い替え（2026-10-03）: 派生テーブル(kd_)は毎回「元データの今の姿」で作り直すのが正。元データから消えた行
// （例: DB_PLの経費行が精算書同期で置き換わった月）が古い数字のまま残らないよう、今回のrunで書かれなかった行を削除する。
// 安全装置: 古い行が今回の行数の半分を超えるときは、取得の不調・部分応答の可能性があるため削除せず警告だけ返す。
async function sweepStale(sb: any, table: string, runId: string, newCount: number): Promise<{ deleted: number; skipped?: string }> {
  const { count: staleCount, error: cErr } = await sb.from(table).select("id", { count: "exact", head: true })
    .or(`sync_run_id.is.null,sync_run_id.neq.${runId}`);
  if (cErr) return { deleted: 0, skipped: "count失敗: " + cErr.message };
  if (!staleCount) return { deleted: 0 };
  if (newCount < 10 || staleCount > newCount * 0.5) return { deleted: 0, skipped: `古い行${staleCount}件が今回${newCount}件の半分超のため削除せず（取得の部分応答の疑い）` };
  const { error: dErr } = await sb.from(table).delete().or(`sync_run_id.is.null,sync_run_id.neq.${runId}`);
  if (dErr) return { deleted: 0, skipped: "delete失敗: " + dErr.message };
  return { deleted: staleCount };
}

async function startRun(sb: any, job: string, periodFrom?: string, periodTo?: string) {
  // 2026-10-03追加: Edge Function側のタイムアウト等で強制終了されると finishRun が呼ばれず、
  // kd_sync_runs に 'running' のまま永久に残る（長期バックフィルで実際に発生）。同じjobの古い
  // 'running'（15分超）は打ち切られたものとして failed に確定させる（鮮度表示が「更新中」のまま固まらないように）。
  try {
    await sb.from("kd_sync_runs").update({
      status: "failed", finished_at: new Date().toISOString(),
      error: "実行が途中で打ち切られました（Edge Functionのタイムアウト等）",
    }).eq("job", job).eq("status", "running").lt("started_at", new Date(Date.now() - 15 * 60000).toISOString());
  } catch (_) { /* 掃除の失敗で本処理は止めない */ }
  const { data, error } = await sb.from("kd_sync_runs")
    .insert({ job, period_from: periodFrom ?? null, period_to: periodTo ?? null, status: "running" })
    .select("id").single();
  if (error) throw new Error("kd_sync_runs開始記録に失敗: " + error.message);
  return data.id as string;
}
// 2026-09-06追加（担当D・監視タスク）: 失敗時はkd_sync_runsへの記録だけでなく、当日中にLarkへも
// 通知する（今まではfinishRun(ok:false)がkd_sync_runsに書くだけで、誰も見ていなければ何日も
// 気づかれない状態だった。実際に9/2〜9/5で5回のdashboard_daily失敗がLark無通知のまま記録されていた）。
// job名も渡してもらい、どのサマリの更新が止まっているか一目で分かるメッセージにする。
async function finishRun(sb: any, runId: string, ok: boolean, rows: number, error?: string, job?: string) {
  await sb.from("kd_sync_runs").update({
    finished_at: new Date().toISOString(), status: ok ? "success" : "failed", rows, error: error ?? null,
  }).eq("id", runId);
  if (!ok) {
    try {
      await sendLark(sb, `⚠️ kd_サマリ更新に失敗しました（${job ?? "job不明"}）\n${(error ?? "").slice(0, 300)}\nrun_id=${runId}\n※次回の自動リフレッシュで再試行されます。繰り返す場合はkd_sync_runsを確認してください。`);
    } catch (_) { /* Lark通知自体の失敗でジョブ本体は止めない */ }
  }
}

async function sendLark(sb: any, text: string) {
  await slackPost(sb, "hq.dev_system", text, { source: "edge", event: "kd_refresh" }); // 2026-11-04 Slack にも並行送信（#本部-開発システム）
  const { data: sec } = await sb.from("app_secrets").select("value").eq("key", "lark_webhook_url").maybeSingle();
  const url = (sec?.value ?? "").trim();
  if (!url) return { ok: false, reason: "app_secretsにlark_webhook_url未設定" };
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg_type: "text", content: { text } }) });
  return { ok: res.ok, status: res.status };
}

// 店舗名の表記ゆれ吸収用の正規化: 全角/半角の括弧・スペースを揃える（「鳥一代（本店）」→「鳥一代 本店」）
function normStoreName(s: string): string {
  return String(s ?? "").replace(/[（(]/g, " ").replace(/[）)]/g, " ").replace(/[\u3000\s]+/g, " ").trim();
}
async function loadStoreMaps(sb: any) {
  const { data: storeRows } = await sb.from("stores").select("id,name,dash_store_name,corporation_id");
  const idByName = new Map<string, string>();
  const corpStatic = new Map<string, string | null>();
  (storeRows ?? []).forEach((s: any) => {
    if (s.dash_store_name) idByName.set(String(s.dash_store_name).trim(), s.id);
    if (!idByName.has(String(s.name).trim())) idByName.set(String(s.name).trim(), s.id);
    corpStatic.set(s.id, s.corporation_id ?? null);
  });
  // 店舗名ゲートウェイ(store_aliases): kind='name'=同一店舗の別表記→idByNameへ。kind='listing'=2枚看板等の別掲載名
  // →listingByName（親店舗のidを返し、看板名は呼び出し側がbrandとして保持する）
  const listingByName = new Map<string, string>();
  const { data: aliasRows } = await sb.from("store_aliases").select("alias,store_id,kind");
  (aliasRows ?? []).forEach((a: any) => {
    const al = String(a.alias ?? "").trim(); if (!al || !a.store_id) return;
    if (a.kind === "listing") listingByName.set(al, a.store_id);
    else if (!idByName.has(al)) idByName.set(al, a.store_id);
  });
  // 法人は「期間で変わる」（2026-10-17・黒霧屋 新横浜 トーホー→LiveGate 2026-11-01）。運営関係(store_operation_relations)の
  // effective_from〜effective_to の期間に当たる運営法人（operator_entity_type='corporation'）をその期間の法人にする。
  // 期間キーは 'YYYY-MM'（月の1日で判定）か 'YYYY-MM-DD'。該当する運営関係が無い・法人でない運営(vendor等)・キー無しは、従来どおり stores.corporation_id。
  const rels = new Map<string, { from: string; to: string | null; corp: string }[]>();
  try {
    const { data: relRows } = await sb.from("store_operation_relations").select("store_id,operator_entity_type,operator_entity_id,effective_from,effective_to");
    (relRows ?? []).forEach((r: any) => {
      if (r.operator_entity_type !== "corporation" || !r.operator_entity_id || !r.effective_from) return;
      const a = rels.get(r.store_id) ?? []; a.push({ from: String(r.effective_from).slice(0, 10), to: r.effective_to ? String(r.effective_to).slice(0, 10) : null, corp: r.operator_entity_id }); rels.set(r.store_id, a);
    });
  } catch (_) { /* 取得できなければ従来どおり stores.corporation_id */ }
  const corpByStoreId = {
    get(storeId: string, key?: string): string | null {
      const base = corpStatic.get(storeId) ?? null;
      const list = rels.get(storeId);
      if (!list || !key) return base;
      const k = String(key).trim(); const d = k.length === 7 ? k + "-01" : k.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return base;
      let hit: { from: string; to: string | null; corp: string } | null = null;
      for (const r of list) { if (r.from <= d && (r.to == null || d <= r.to) && (!hit || r.from > hit.from)) hit = r; }
      return hit ? hit.corp : base;
    },
  };
  return { idByName, corpByStoreId, listingByName };
}
// 生の名前→正規化した名前の順に引く。見つからなければnull（呼び出し側がkd_unresolved_namesへ隔離）
function lookupStore(maps: { idByName: Map<string, string>; listingByName: Map<string, string> }, raw: string): { store_id: string; brand: string } | null {
  const r = String(raw ?? "").trim(); const n = normStoreName(r);
  const id = maps.idByName.get(r) ?? maps.idByName.get(n);
  if (id) return { store_id: id, brand: "" };
  const lid = maps.listingByName.get(r) ?? maps.listingByName.get(n);
  if (lid) return { store_id: lid, brand: n };
  return null;
}

// 受付窓口がウォークイン扱いか（画面 app.js の rsvWalkinCh_ と同じ判定。表記ゆれ: Ring-style/Ringstyle/Ring style/RING-STYLE/リングスタイル・いちご屋）
function isWalkinChannel(raw: string): boolean {
  const ch = String(raw ?? "").trim().normalize("NFKC");
  if (/ウォークイン|walk-?in/i.test(ch)) return true;
  if (/^ring[\s\-_–—ー]*style$/i.test(ch) || ch === "リングスタイル" || /いちご屋|イチゴヤ|苺屋/.test(ch)) return true;
  return false;
}
// ============== op=reservation_daily: kd_reservation_daily_summary ==============
async function refreshReservationDaily(sb: any, body: any) {
  const from = typeof body.from === "string" ? body.from : addDays(jstToday(), -1); // 既定=前日分（当日分の後追い変化も拾うため翌回で上書きされる）
  const to = typeof body.to === "string" ? body.to : jstToday();
  const runId = await startRun(sb, "kd_reservation_daily_summary", from, to);
  try {
    const { corpByStoreId } = await loadStoreMaps(sb);
    // 2026-10-03修正: PostgRESTは1リクエスト最大1000行で打ち切るため、過去分のバックフィル
    // （from/to指定で数万行）では無言で欠落する。visit_date,idの安定順でページングして全件読む。
    // （既定の「前日〜当日」だけなら従来どおり1ページで済む）
    const data: any[] = [];
    const PAGE = 1000;
    for (let offset = 0; offset < 400000; offset += PAGE) {
      const { data: page, error: pageErr } = await sb.from("rsv_reservations")
        .select("store_id,visit_date,visit_time,party_size,status_normalized,channel_raw,created_at_source,imported_at,store_account")
        .gte("visit_date", from).lte("visit_date", to)
        .not("store_account", "in", `(${EXCLUDE_ACCOUNTS_TEMP.map((n) => `"${n}"`).join(",")})`)
        .order("visit_date", { ascending: true }).order("id", { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (pageErr) throw new Error(pageErr.message);
      if (!page || !page.length) break;
      data.push(...page);
      if (page.length < PAGE) break;
    }

    type Day = {
      store_id: string; period_date: string; reservation_count: number; party_size_sum: number;
      same_day_count: number; same_day_party: number; walkin_count: number; walkin_party: number;
      cancel: Record<string, { count: number; party: number }>; channel: Record<string, { count: number; party: number }>;
      maxImportedAt: string | null; sourceCount: number;
    };
    const byKey = new Map<string, Day>();
    for (const r of (data ?? []) as any[]) {
      const key = `${r.store_id}|${r.visit_date}`;
      const d = byKey.get(key) ?? {
        store_id: r.store_id, period_date: r.visit_date, reservation_count: 0, party_size_sum: 0,
        same_day_count: 0, same_day_party: 0, walkin_count: 0, walkin_party: 0, cancel: {}, channel: {},
        maxImportedAt: null, sourceCount: 0,
      };
      d.sourceCount++;
      const party = Number(r.party_size) || 0;
      const status = String(r.status_normalized || "");
      if (r.imported_at && (!d.maxImportedAt || r.imported_at > d.maxImportedAt)) d.maxImportedAt = r.imported_at;

      if (status.startsWith("cancelled")) {
        const kind = status.replace(/^cancelled_/, "") || "other"; // user/other/store/noshow
        const cur = d.cancel[kind] ?? { count: 0, party: 0 };
        cur.count++; cur.party += party; d.cancel[kind] = cur;
      } else {
        const channel = String(r.channel_raw || "").trim();
        if (channel) {
          const cur = d.channel[channel] ?? { count: 0, party: 0 };
          cur.count++; cur.party += party; d.channel[channel] = cur;
        }
        if (isWalkinChannel(channel)) {
          // 2026-12-13 社長指示: いちご屋／Ring-style／ウォークインは「予約」に数えず、ウォークインとして数える（予約件数・予約人数・当日予約・予約売上見込に入れない）
          d.walkin_count++; d.walkin_party += party;
        } else {
          d.reservation_count++;
          d.party_size_sum += party;
          const createdDate = r.created_at_source ? String(r.created_at_source).slice(0, 10) : null;
          if (createdDate && createdDate === r.visit_date) { d.same_day_count++; d.same_day_party += party; }
        }
      }
      byKey.set(key, d);
    }

    // 客単価（avg_check）が既にkd_dashboard_daily_summaryにあれば予約売上見込を計算する
    // （.or()のクエリ長対策で日数が多いバックフィル実行時はスキップ＝expected_salesはnullのまま）
    const days = [...byKey.values()];
    const storeDatePairs = days.map((d) => `and(store_id.eq.${d.store_id},period_date.eq.${d.period_date})`);
    const avgCheckMap = new Map<string, number>();
    if (storeDatePairs.length && storeDatePairs.length <= 200) {
      const { data: dashRows } = await sb.from("kd_dashboard_daily_summary")
        .select("store_id,period_date,avg_check").or(storeDatePairs.join(","));
      (dashRows ?? []).forEach((r: any) => { if (r.avg_check != null) avgCheckMap.set(`${r.store_id}|${r.period_date}`, Number(r.avg_check)); });
    }

    const upserts = days.map((d) => {
      const avgCheck = avgCheckMap.get(`${d.store_id}|${d.period_date}`);
      return {
        store_id: d.store_id, corporation_id: corpByStoreId.get(d.store_id, d.period_date) ?? null, period_date: d.period_date,
        reservation_count: d.reservation_count, party_size_sum: d.party_size_sum,
        same_day_count: d.same_day_count, same_day_party: d.same_day_party,
        walkin_count: d.walkin_count, walkin_party: d.walkin_party,
        cancel_breakdown: d.cancel, channel_breakdown: d.channel,
        expected_sales: avgCheck != null ? Math.round(d.party_size_sum * avgCheck) : null,
        source_updated_at: d.maxImportedAt, computed_at: new Date().toISOString(),
        source_count: d.sourceCount, sync_run_id: runId,
      };
    });
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_reservation_daily_summary").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,period_date" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    await finishRun(sb, runId, true, upserts.length);
    return { ok: true, job: "reservation_daily", from, to, rows: upserts.length, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_reservation_daily_summary");
    return { ok: false, error: String(e) };
  }
}

// ============== op=dashboard_daily: kd_dashboard_daily_summary ==============
// dash_id/dash_pw（app_secrets）でログイン→token付きでbqDailyStoreを呼ぶ。labor-allocation-compareの
// dashSecrets()/dashCall()と全く同じ方式（GAS変更なし・既存のログイン経由アクションを叩くだけ）。
async function dashSecrets(sb: any) {
  const { data } = await sb.from("app_secrets").select("key,value").in("key", ["dash_id", "dash_pw"]);
  const m: Record<string, string> = {};
  (data ?? []).forEach((r: any) => { m[r.key] = (r.value ?? "").trim(); });
  return { id: m.dash_id ?? "", pw: m.dash_pw ?? "" };
}
// 2026-09-18追加（ラウンド6§1・実装指示書の背景記述より）: GAS Webアプリは一時的にGoogleの
// ボット判定ページ（HTML・404/405相当）を返すことがあると担当Aが特定・対症療法済み（tori-dashboard
// 側のsupalogin等にリトライを追加）。keiei-kd-refresh側も同じDASH_API_URLへログイン経由で呼んでおり、
// 実際に直近24時間でdashboard_dailyが3/17回この症状で失敗していた（kd_sync_runsで確認）。
// 毎時リフレッシュなので次の回で自然に復旧するとはいえ、担当A側の対策と同じ考え方で軽いリトライを
// 入れておく（最大3回・指数バックオフ）。JSON以外（HTML等）が返ってきた回だけ再試行し、
// 正常なJSONエラー応答（{ok:false,error:...}）は再試行しない（無限ループ防止・本当のエラーを隠さない）。
async function dashCall(body: unknown, attempt = 1): Promise<any> {
  const res = await fetch(DASH_API_URL, {
    method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, attempt * 1500)); // 1.5秒→3秒
      return dashCall(body, attempt + 1);
    }
    return { ok: false, error: `ダッシュボードの応答を読めませんでした（${attempt}回試行・Googleボット判定等の一時的な不調の可能性）: ` + text.slice(0, 200) };
  }
}
// ---- GASログインの使い回し（2026-10-03・ラウンド6§7 P① 実測で発覚した不具合の修正）----
// 従来は各opが毎回action:'login'を呼んでいたため、連携用アカウント(dash_id)のセッションが
// 1日約48件×14日=約670件ds_sessionsに溜まっていた（毎時×3op。GAS側のPropertiesServiceにも
// tok_*が二重書きされるため、設計書§2-4「tok_が溜まって満杯→セッション切れ」の一因になっていた）。
// 本来セッションは14日のスライディング期限なので、1つを使い回せば足りる。トークンはapp_secrets
// (service_role専用・dash_pwと同じ置き場)に保存し、unauthorizedが返った時だけ取り直す。
const DASH_TOKEN_KEY = "kd_refresh_dash_token";
let dashTokenMemo: string | null = null; // 同一isolate内の再利用（app_secrets読み出しも省く）
async function dashLoginAndStore(sb: any): Promise<string> {
  const { id, pw } = await dashSecrets(sb);
  if (!id || !pw) throw new Error("app_secretsにdash_id/dash_pwが未設定です");
  const login = await dashCall({ action: "login", id, pw });
  if (!login.ok || !login.token) throw new Error("ダッシュボードへのログインに失敗: " + (login.error ?? ""));
  await sb.from("app_secrets").upsert({ key: DASH_TOKEN_KEY, value: login.token, updated_at: new Date().toISOString() }, { onConflict: "key" });
  dashTokenMemo = login.token;
  return login.token;
}
async function dashAuthed(sb: any, action: string, extra: Record<string, unknown> = {}): Promise<any> {
  let token = dashTokenMemo;
  if (!token) {
    const { data } = await sb.from("app_secrets").select("value").eq("key", DASH_TOKEN_KEY).maybeSingle();
    token = (data?.value ?? "").trim() || null;
  }
  if (!token) token = await dashLoginAndStore(sb);
  const isUnauth = (r: any) => r && r.ok === false && /unauthorized/i.test(String(r.error ?? ""));
  let res = await dashCall({ action, token, ...extra });
  if (isUnauth(res)) {
    // 2026-10-03実測: 発行直後の有効なセッションでもunauthorizedが返ることがある。GAS側sessionGet_が
    // Supabase読み取りの一時失敗(非200/例外)を「セッション無し」と同じnull扱いにし、Properties側が
    // 掃除済みだとunauthorizedになるため（tori-dashboard gas/Code.gs sessionSupaGet_/sessionGet）。
    // そこで①同じトークンを2秒後に1回だけ再試行 ②それでもダメなら取り直し（無駄なセッション量産を避ける）
    await new Promise((r) => setTimeout(r, 2000));
    res = await dashCall({ action, token, ...extra });
    if (isUnauth(res)) {
      token = await dashLoginAndStore(sb);
      res = await dashCall({ action, token, ...extra });
    }
  }
  return res;
}

async function bqDailyStoreFull(sb: any, months: number) {
  const res = await dashAuthed(sb, "bqDailyStore", { months: months + 1 });
  if (!res.ok) throw new Error("bqDailyStore取得に失敗: " + (res.error ?? ""));
  return (res.sheets?.daily ?? []) as any[][];
}

async function refreshDashboardDaily(sb: any, body: any) {
  const months = Math.max(1, Number(body.months) || 2);
  const runId = await startRun(sb, "kd_dashboard_daily_summary");
  try {
    const { idByName, corpByStoreId } = await loadStoreMaps(sb);
    const rawRows = await bqDailyStoreFull(sb, months);
    const unmatched = new Set<string>();
    type Row = {
      store_id: string; period_date: string; net_sales: number; guests: number; parties: number;
      cost: number; labor: number; labor_pa: number; labor_emp: number;
      cash: number; employee_salary_bonus: number; statutory_welfare: number; commute_allowance: number;
    };
    const parsed: Row[] = [];
    for (let r = 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      const storeName = String(row[1] ?? "").trim();
      const dateStr = toDateStr(row[0]);
      if (!storeName || !dateStr) continue;
      const storeId = idByName.get(storeName);
      if (!storeId) { unmatched.add(storeName); continue; }
      // 列順（bqDailyStore・tori-dashboard/gas/Code.gs:1523 BQ_DAILY_STORE_HEADER参照）: date,store_name,
      // net_sales,guests_total,parttime_labor,fulltime_labor,labor_total,cogs,cash,employee_salary_bonus,
      // statutory_welfare,commute_allowance,parties_total
      // 2026-09-06追加: cost(cogs=row[7])/labor(labor_total=row[6])。2026-09-18追加: labor_pa(row[4])/
      // labor_emp(row[5])——kd_store_monthly_summary(TK-63)のF率/L率カード用の内訳（既に取得していたのに
      // 保存していなかった列。cost/laborと同じ経緯）。
      parsed.push({
        store_id: storeId, period_date: dateStr, net_sales: num(row[2]), guests: num(row[3]), parties: num(row[12]),
        cost: num(row[7]), labor: num(row[6]), labor_pa: num(row[4]), labor_emp: num(row[5]),
        // 2026-10-05追加（F2・依頼_レーンP_経営D_F2用kd追加 #1）: 現金売上・社員給与賞与・法定福利・通勤手当（fact_daily_store互換）
        cash: num(row[8]), employee_salary_bonus: num(row[9]), statutory_welfare: num(row[10]), commute_allowance: num(row[11]),
      });
    }

    // 人件費の内訳をSupabaseの月給判定で上書き（2026-11-15・ユーザー指示）: 2026-10-01以降は、アルバイト＝打刻（その日に月給でない人）、社員＝社員給料・インセンティブ配分のみ。
    //   スマレジ給与明細からの社員の予備計上はしない／アルバイトだった時期は社員に変わっても必ずアルバイト。BQ(GAS)側の値は使わない。DBの labor_split_daily()（2026-11-15_labor_split_by_pay_type.sql）
    const LABOR_SPLIT_FROM = "2026-10-01";
    try {
      const lsDates = parsed.map((p) => p.period_date).filter((d) => d >= LABOR_SPLIT_FROM).sort();
      if (lsDates.length) {
        const ls = await fetchAll((f, t) => sb.rpc("labor_split_daily", { p_from: lsDates[0], p_to: [lsDates[lsDates.length - 1], jstToday()].sort().pop()! }).order("work_date").order("store_id").range(f, t));
        const lsMap = new Map<string, any>();
        for (const r of (ls ?? []) as any[]) lsMap.set(`${r.store_id}|${String(r.work_date).slice(0, 10)}`, r);
        // 2026-12-13（社長ルール・担当F依頼）: 社員の人件費は、シフトや売上のある日だけでなく「その月の全日」へ暦日割りで載せる。
        //   売上・シフトの行が無い日（配分のある店舗）にも行を作り、月の合計を配分の登録額に合わせる。今日(JST)より先の日は社員分を出さない（行も作らない）。
        const today = jstToday();
        const have = new Set(parsed.map((p) => `${p.store_id}|${p.period_date}`));
        const lo = parsed.map((p) => p.period_date).sort()[0];
        for (const r of (ls ?? []) as any[]) {
          const d = String(r.work_date).slice(0, 10);
          const k = `${r.store_id}|${d}`;
          if (d < LABOR_SPLIT_FROM || d > today || d < lo || have.has(k)) continue;
          if (!(Number(r.emp_total) > 0)) continue;
          parsed.push({ store_id: r.store_id, period_date: d, net_sales: 0, guests: 0, parties: 0, cost: 0, labor: 0, labor_pa: 0, labor_emp: 0,
            cash: 0, employee_salary_bonus: 0, statutory_welfare: 0, commute_allowance: 0 });
          have.add(k);
        }
        for (const p of parsed) {
          if (p.period_date < LABOR_SPLIT_FROM) continue;
          const r = lsMap.get(`${p.store_id}|${p.period_date}`);
          const futureDay = p.period_date > today;   // 今日より先の日: 社員分は出さない（アルバイトの予定分だけ従来どおり）
          const pa = Number(r?.pa) || 0, emp = futureDay ? 0 : (Number(r?.emp_total) || 0);
          p.labor_pa = pa; p.labor_emp = emp; p.labor = pa + emp;
          p.employee_salary_bonus = futureDay ? 0 : (Number(r?.emp_salary) || 0); p.statutory_welfare = futureDay ? 0 : (Number(r?.emp_statutory) || 0); p.commute_allowance = futureDay ? 0 : (Number(r?.emp_commute) || 0);
        }
      }
    } catch (e) { console.error("labor_split_daily 失敗（BQ値のまま続行）:", String(e).slice(0, 200)); }

    // 前年同曜日比較: 同じ店舗の364日前（同曜日）の行を自テーブルから引く（蓄積が浅いうちはnullのまま）
    const priorDates = [...new Set(parsed.map((p) => addDays(p.period_date, -364)))];
    const storeIds = [...new Set(parsed.map((p) => p.store_id))];
    const priorMap = new Map<string, number>();
    if (priorDates.length && storeIds.length) {
      const priorRows: any[] = [];
      for (let i = 0; i < priorDates.length; i += 60) {   // URLが長くなりすぎないよう日付は60件ずつ
        const chunk = priorDates.slice(i, i + 60);
        priorRows.push(...await fetchAll((f, t) => sb.from("kd_dashboard_daily_summary")
          .select("store_id,period_date,net_sales").in("store_id", storeIds).in("period_date", chunk)
          .order("period_date").order("store_id").range(f, t)));
      }
      priorRows.forEach((r: any) => priorMap.set(`${r.store_id}|${r.period_date}`, Number(r.net_sales) || 0));
    }

    const upserts = parsed.map((p) => {
      const priorDate = addDays(p.period_date, -364);
      const priorSales = priorMap.get(`${p.store_id}|${priorDate}`);
      return {
        store_id: p.store_id, corporation_id: corpByStoreId.get(p.store_id, p.period_date) ?? null, period_date: p.period_date,
        net_sales: p.net_sales, guests: p.guests, parties: p.parties, cost: p.cost, labor: p.labor,
        labor_pa: p.labor_pa, labor_emp: p.labor_emp,
        cash: p.cash, employee_salary_bonus: p.employee_salary_bonus, statutory_welfare: p.statutory_welfare, commute_allowance: p.commute_allowance,
        avg_check: p.guests ? Math.round(p.net_sales / p.guests) : null,
        prior_year_same_weekday_sales: priorSales ?? null,
        prior_year_same_weekday_ratio: priorSales ? (p.net_sales / priorSales) : null,
        source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(),
        source_count: 1, sync_run_id: runId,
      };
    });
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_dashboard_daily_summary").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,period_date" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    // 2026-09-06追加（担当D・監視タスク）: 未対応の店舗名はkd_sync_runs.errorに埋めるだけでなく、
    // kd_unresolved_namesへも隔離登録する（既存RPC・(source_table,kind,raw_name)でupsert・
    // 再出現のたびoccurrences+1）。こうしないとmorning-watchdogのkd_unresolved件数チェック（担当D実装）
    // からは見えないまま埋もれてしまう。
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_dashboard_daily_summary", p_kind: "store", p_raw_name: nm }); }
      catch (_) { /* 隔離登録の失敗でリフレッシュ本体は止めない */ }
    }
    await finishRun(sb, runId, true, upserts.length, unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : undefined);
    return { ok: true, job: "dashboard_daily", rows: upserts.length, unmatched: [...unmatched], sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_dashboard_daily_summary");
    return { ok: false, error: String(e) };
  }
}

// ============== op=store_monthly: kd_store_monthly_summary（TK-63・2026-09-18） ==============
async function bqGetSpotRows(sb: any): Promise<any[][]> {
  // 2026-10-13: スポット人件費の正本はSupabase(spot_entries)。app_secrets.spot_source='entries' の間はGAS(stg_spot)ではなく正本から同じ列形式で返す
  const { data: flag } = await sb.from("app_secrets").select("value").eq("key", "spot_source").maybeSingle();
  if ((flag?.value ?? "").trim() === "entries") {
    const list = await fetchAll((f: number, t: number) => sb.from("spot_entries")
      .select("id,work_date,kind,amount,headcount,memo,entered_by,entered_at,stores(name,dash_store_name)").is("deleted_at", null).order("id").range(f, t));
    const out: any[][] = [["日付", "店舗名", "区分", "金額", "人数", "メモ", "入力者", "入力日時", "ID"]];
    for (const r of list) {
      const st = Array.isArray(r.stores) ? r.stores[0] : r.stores;
      const nm = String((st?.dash_store_name ?? "").trim() || st?.name || "");
      out.push([String(r.work_date), nm, r.kind, r.amount, r.headcount ?? "", r.memo ?? "", r.entered_by ?? "", r.entered_at ?? "", r.id]);
    }
    return out;
  }
  const res = await dashAuthed(sb, "bqGetSpot");
  if (!res.ok) throw new Error("bqGetSpot取得に失敗: " + (res.error ?? ""));
  return (res.sheets?.["スポット人件費"] ?? Object.values(res.sheets ?? {})[0] ?? []) as any[][];
}

// デリバリー売上の税抜換算率（税込8%）。DBの fl_delivery_tax_divisor() と同じ値。変更する時は両方（Q11の最終回答）
const FL_DELIVERY_TAX_DIVISOR = 1.08;

async function refreshStoreMonthly(sb: any) {
  const runId = await startRun(sb, "kd_store_monthly_summary");
  try {
    const { idByName, corpByStoreId } = await loadStoreMaps(sb);

    // ①売上/原価/PA/社員人件費: kd_dashboard_daily_summaryの月合計（dashboard_dailyのmonths窓の範囲内のみ）
    const dashRows = await fetchAll((f, t) => sb.from("kd_dashboard_daily_summary")
      .select("store_id,period_date,net_sales,cost,labor,labor_pa,labor_emp")
      .order("period_date").order("store_id").range(f, t));
    type Bucket = {
      store_id: string; year_month: string; sales: number; cost: number; labor: number; labor_pa: number; labor_emp: number; labor_spot: number;
    };
    const byKey = new Map<string, Bucket>();
    // 当月途中の過大対策（TK-252）: 売上がまだ無い未来日の仕入・人件費の「予定値」まで月合計に入れると率が高く出るため、
    //   店舗ごとに「売上のある最終日」までの行だけを集計する（過去月は最終日が月末以降なので全行が対象＝値は不変）。売上が一度も無い店は従来どおり全行
    const lastSalesDate = new Map<string, string>();
    for (const r of (dashRows ?? []) as any[]) {
      if ((Number(r.net_sales) || 0) > 0) {
        const d = String(r.period_date).slice(0, 10);
        if (!lastSalesDate.has(r.store_id) || d > (lastSalesDate.get(r.store_id) as string)) lastSalesDate.set(r.store_id, d);
      }
    }
    const beforeCutoff = (storeId: string, date: unknown) => { const lim = lastSalesDate.get(storeId); return !lim || String(date).slice(0, 10) <= lim; };
    for (const r of (dashRows ?? []) as any[]) {
      if (!beforeCutoff(r.store_id, r.period_date)) continue;
      const ym = String(r.period_date).slice(0, 7);
      const key = `${r.store_id}|${ym}`;
      const b = byKey.get(key) ?? { store_id: r.store_id, year_month: ym, sales: 0, cost: 0, labor: 0, labor_pa: 0, labor_emp: 0, labor_spot: 0 };
      b.sales += Number(r.net_sales) || 0; b.cost += Number(r.cost) || 0; b.labor += Number(r.labor) || 0;
      b.labor_pa += Number(r.labor_pa) || 0; b.labor_emp += Number(r.labor_emp) || 0;
      byKey.set(key, b);
    }

    // ②スポット人件費（stg_spot・bqGetSpot経由）を月合計してマージ
    const unmatched = new Set<string>();
    const spotRows = await bqGetSpotRows(sb);
    // 列: 日付,店舗名,区分,金額,人数,メモ,入力者,入力日時,ID（tori-dashboard/gas/Code.gs:2601 bqGetSpot参照）
    for (let r = 1; r < spotRows.length; r++) {
      const row = spotRows[r];
      const storeName = String(row[1] ?? "").trim();
      const dateStr = toDateStr(row[0]);
      if (!storeName || !dateStr) continue;
      const storeId = idByName.get(storeName);
      if (!storeId) { unmatched.add(storeName); continue; }
      if (!beforeCutoff(storeId, dateStr)) continue;   // スポット人件費も同じ最終日まで
      const ym = dateStr.slice(0, 7);
      const key = `${storeId}|${ym}`;
      const b = byKey.get(key) ?? { store_id: storeId, year_month: ym, sales: 0, cost: 0, labor: 0, labor_pa: 0, labor_emp: 0, labor_spot: 0 };
      b.labor_spot += num(row[3]);
      byKey.set(key, b);
    }

    // ③売上目標: dash_sales_target_dailyの月合計
    const yms = [...new Set([...byKey.values()].map((b) => b.year_month))];
    const storeIds = [...new Set([...byKey.values()].map((b) => b.store_id))];
    const budgetByKey = new Map<string, number>();
    if (yms.length && storeIds.length) {
      const minYm = yms.sort()[0], maxYm = yms.sort()[yms.length - 1];
      const targetRows = await fetchAll((f, t) => sb.from("dash_sales_target_daily")
        .select("store_id,biz_date,sales_target")
        .in("store_id", storeIds).gte("biz_date", `${minYm}-01`).lt("biz_date", addDays(`${maxYm}-01`, 32))
        .order("biz_date").order("store_id").range(f, t));
      targetRows.forEach((r: any) => {
        const key = `${r.store_id}|${String(r.biz_date).slice(0, 7)}`;
        budgetByKey.set(key, (budgetByKey.get(key) ?? 0) + (Number(r.sales_target) || 0));
      });
    }

    // ④デリバリー売上（kd_delivery_daily・TK-252 店舗日報v2）: F/L/FL の分母＝FL計算用売上＝店内売上＋デリバリー÷1.08（税込8%→税抜）。sales列は店内のまま
    //    換算率は DB の fl_delivery_tax_divisor() と同じ値（FL_DELIVERY_TAX_DIVISOR）。丸めずに合計する
    const deliveryByKey = new Map<string, number>();
    const dvRows = await fetchAll((f, t) => sb.from("kd_delivery_daily").select("store_id,biz_date,net_sales").order("biz_date").order("store_id").range(f, t));
    for (const r of (dvRows ?? []) as any[]) {
      const key = `${r.store_id}|${String(r.biz_date).slice(0, 7)}`;
      deliveryByKey.set(key, (deliveryByKey.get(key) ?? 0) + (Number(r.net_sales) || 0));
    }

    // ⑤店舗間移動（pl_entries: source='店舗間移動'・category='F'・未削除）を店舗×月の原価に加算（2026-11-13・ユーザー指示。DBの fl_transfer_adj() と同じ定義）。
    //    日付は memo 末尾の移動日。売上のある最終日（beforeCutoff）までの分だけ。移動は全店合計で0（付け替え）
    const transferByKey = new Map<string, number>();
    const trRows = await fetchAll((f, t) => sb.from("pl_entries").select("id,store_id,memo,amount").eq("source", "店舗間移動").eq("category", "F").is("deleted_at", null).order("id").range(f, t));
    for (const r of (trRows ?? []) as any[]) {
      const m = /:(\d{4}-\d{2}-\d{2})$/.exec(String(r.memo ?? ""));
      if (!m || !r.store_id || !beforeCutoff(r.store_id, m[1])) continue;
      const key = `${r.store_id}|${m[1].slice(0, 7)}`;
      transferByKey.set(key, (transferByKey.get(key) ?? 0) + (Number(r.amount) || 0));
    }

    const shiireS = await loadShiireInfo(sb);   // TK-222: 無効(既定)なら何もしない。確定月は原価を承認済み請求書の仕入高合計に置換（PLと同じ）
    const upserts = [...byKey.values()].map((b) => {
      const shS = shiireS.enabled ? shiireS.byKey.get(`${b.store_id}|${b.year_month}`) : undefined;
      const shiireCols: Record<string, unknown> = {};
      if (shiireS.enabled) {
        if (shS && shS.confirmed) { shiireCols.cost_siire = b.cost; b.cost = shS.amount; shiireCols.shiire_status = "confirmed"; }
        else { shiireCols.cost_siire = null; shiireCols.shiire_status = shS && shS.vendors > 0 ? "partial" : null; }
      }
      b.cost += transferByKey.get(`${b.store_id}|${b.year_month}`) ?? 0;   // 店舗間移動を原価に加算（上の置換の後）
      // 人件費合計はapp.js stat()と同じ定義＝fact_daily_store.labor_cost_total(日次のlabor列の和)+スポット。
      // PA+社員の和ではない（API切替前の月は賞与・法定福利・通勤手当等を含むため和の2倍超になる月がある）。
      const laborTotal = b.labor + b.labor_spot;
      const flDelivery = (deliveryByKey.get(`${b.store_id}|${b.year_month}`) ?? 0) / FL_DELIVERY_TAX_DIVISOR;
      const flSales = b.sales + flDelivery;   // FL計算用売上（デリバリーなしの店舗・月は sales と同じ＝従来と同じ値）
      const costRate = flSales > 0 ? b.cost / flSales : null;
      const laborRate = flSales > 0 ? laborTotal / flSales : null;
      const budgetSales = budgetByKey.get(`${b.store_id}|${b.year_month}`) ?? null;
      return {
        store_id: b.store_id, corporation_id: corpByStoreId.get(b.store_id, b.year_month) ?? null, year_month: b.year_month,
        ...shiireCols,
        sales: b.sales, fl_sales: flSales, fl_delivery_sales: flDelivery, cost: b.cost, cost_rate: costRate,
        labor_pa: b.labor_pa, labor_emp: b.labor_emp, labor_other: b.labor - b.labor_pa - b.labor_emp, labor_spot: b.labor_spot, labor_total: laborTotal, labor_rate: laborRate,
        fl_rate: costRate != null && laborRate != null ? costRate + laborRate : null,
        gross_profit: b.sales - b.cost,
        budget_sales: budgetSales, budget_diff: budgetSales != null ? b.sales - budgetSales : null,
        budget_rate: budgetSales ? b.sales / budgetSales : null,
        source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(),
        source_count: 1, sync_run_id: runId,
      };
    });
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_store_monthly_summary").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,year_month" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_store_monthly_summary", p_kind: "store", p_raw_name: nm }); }
      catch (_) { /* noop */ }
    }
    await finishRun(sb, runId, true, upserts.length, unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : undefined);
    const spotEntries = await mirrorEntries(sb, "spot", spotRows);   // 行ミラー(kd_spot_entries)。同じ取得結果を再利用
    return { ok: true, job: "store_monthly", rows: upserts.length, unmatched: [...unmatched], entries: { spot: spotEntries }, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_store_monthly_summary");
    return { ok: false, error: String(e) };
  }
}

// ============== op=pl_monthly: kd_pl_monthly_summary ==============
// app.jsのplCatOf()と全く同じ判定ルール（Code.gs/app.js自体は無変更・ここに移植しただけ）。
function plCatOf(v: unknown): "F" | "L" | "A" | "R" | "O" {
  const s = String(v ?? "").trim().toUpperCase().replace(/[Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  if (!s) return "O";
  if (s[0] === "F" || /仕入|原価/.test(s)) return "F";
  if (s[0] === "L" || /人件/.test(s)) return "L";
  if (s[0] === "A" || /広告/.test(s)) return "A";
  if (s[0] === "R" || /家賃|賃料/.test(s)) return "R";
  return "O";
}
// 業務委託精算書由来のPL反映（2026-09-06追加・司令塔指示）。tori-dashboard/gas/Code.gs:2970の
// PL_SEISAN_CAT_MEMO/PL_SEISAN_ACCOUNT_CAT_/plSeisanGuessCat_と全く同じ判定（GAS側は無変更・移植のみ）。
// syncSeisanCategoriesToPlがDB_PLへ書き込む際にこのmemoを付けるため、bqGetPLの結果からこのmemoの
// 行だけを抜き出せば「業務委託精算書経由で実際にDB_PLへ届いた金額」を裏付けできる。
const PL_SEISAN_CAT_MEMO = "自動｜精算書";
const PL_SEISAN_ACCOUNT_CAT: Record<string, "S" | "F" | "L" | "A" | "R" | "O" | "X"> = {
  "役員報酬": "L", "法定福利費": "L", "通勤手当": "L", "旅費交通費": "L", "賞与積立": "L", "退職金等": "L",
  "地代家賃": "R", "家賃": "R", "リース料": "R", "家賃更新按分": "R", "広告宣伝費": "A", "販売促進費": "A",
  "水道光熱費": "O", "通信費": "O", "備品・消耗品費": "O", "消耗品・備品費": "O", "修繕費": "O", "衛生管理費": "O", "カード手数料": "O",
  "支払手数料": "O", "支払報酬料": "O", "採用教育費": "O", "接待交際費": "O", "会議費": "O", "慶弔見舞費": "O",
  "保険料": "O", "租税公課": "O", "減価償却費": "O", "福利厚生費": "O", "諸会費": "O", "雑費": "O", "本部経費（按分）": "O",
  "その他売上": "S", "銀行返済": "X", "仕入高": "F", "仕入（食材・飲料）": "F", "運営委託費": "O",
};
function plSeisanGuessCat(name: string): "S" | "F" | "L" | "A" | "R" | "O" | "X" {
  if (PL_SEISAN_ACCOUNT_CAT[name]) return PL_SEISAN_ACCOUNT_CAT[name];
  if (/給料|雑給|人件費|法定福利|通勤/.test(name)) return "L";
  if (/広告|販促/.test(name)) return "A";
  if (/家賃|賃料/.test(name)) return "R";
  if (/仕入/.test(name)) return "F";
  if (/売上/.test(name)) return "S";
  return "O";
}

// PL行の取得元。既定=GAS bqGetPL（DB_PL→stg_pl）。app_secrets.pl_source='entries' のときは正本テーブル pl_entries（F3・2026-10-06）から
// 同じ列形式（年月,店舗名,勘定科目,区分,金額,メモ,補助科目）に組み立てて返す＝以降のpl_monthly/kd_pl_entriesの処理は無変更。
// memo列は「自動｜…」の行ではsourceを入れる（精算書由来の判定 PL_SEISAN_CAT_MEMO がmemoで行われているため）。切替は移行手順（取込・突合）完了後。
// 自動連携行の判定（担当A定義・2026-10-06）。stg_pl(DB_PL)のmemoがこれに当たる行は自動連携＝GAS側が書き続ける。それ以外は手入力＝pl_entriesが正本。
// 戻り値=source（精算書は'自動｜精算書'のまま。店舗間移動はmemoが可変なので'店舗間移動'に束ねる）。手入力ならnull。
function plAutoSourceOf(memo: unknown): string | null {
  const m = String(memo ?? "").trim();
  if (m.startsWith("自動｜")) return m;
  if (/（自動計上）$/.test(m)) return m;                      // 運営委託費（自動計上）/媒体販促費（自動計上）
  if (m.startsWith("店舗間移動:") || m.startsWith("店舗間移動：")) return "店舗間移動";
  return null;
}
// 区分が空/「？」等の行を S/F/L/A/R/O/X に寄せる（supabase/2026-10-06_pl_entries_master.sql の pl_entries_import_from_kd と同じ規則）
// 勘定科目→区分の正（2026-11-03 ユーザー確定・MFの考え方に合わせた。旅費交通費=O／通勤手当=L）。account_items(科目マスタ)と同じ。
// 取込時にこの表で区分を上書きする（GAS側・シート側の区分が誤っていても、画面では科目マスタどおりになる）。
const PL_ITEM_CAT_FINAL: Record<string, string> = {
  "役員報酬": "L", "法定福利費": "L", "通勤手当": "L", "賞与積立": "L", "退職金等": "L",
  "地代家賃": "R", "家賃": "R", "リース料": "R", "家賃更新按分": "R", "広告宣伝費": "A", "販売促進費": "A",
  "水道光熱費": "O", "通信費": "O", "備品・消耗品費": "O", "消耗品・備品費": "O", "修繕費": "O", "衛生管理費": "O", "カード手数料": "O", "支払手数料": "O", "支払報酬料": "O",
  "採用教育費": "O", "接待交際費": "O", "会議費": "O", "慶弔見舞費": "O", "保険料": "O", "租税公課": "O", "減価償却費": "O", "福利厚生費": "O",
  "諸会費": "O", "雑費": "O", "本部経費（按分）": "O", "媒体販促費（自動）": "O", "運営委託費": "O", "旅費交通費": "O",
  "その他売上": "S", "銀行返済": "X", "仕入高": "F", "仕入（食材・飲料）": "F",
};
// 科目名のゆれ（取込時に正規化）。『支払手数料/Mostfun』のように科目名に補助科目が付いたものは 科目=スラッシュ前・補助科目=スラッシュ後 に分ける
const PL_ITEM_ALIAS: Record<string, string> = { "消耗品・備品費": "備品・消耗品費", "消耗品費": "備品・消耗品費", "仕入（食材・飲料）": "仕入高", "家賃": "地代家賃" };   // 2026-11-27/28: MFの科目名「備品・消耗品費」「仕入高」「地代家賃」に統一（社長決定）
function plNormalizeItem(item: string, sub: string): { item: string; sub: string } {
  let it = item, sb = sub;
  const i = it.indexOf("/");
  if (i > 0 && PL_ITEM_CAT_FINAL[it.slice(0, i)]) { const tail = it.slice(i + 1).trim(); it = it.slice(0, i); if (!sb || /^外部連携:/.test(sb)) sb = tail + (sb ? "　" + sb : ""); }
  if (PL_ITEM_ALIAS[it]) it = PL_ITEM_ALIAS[it];
  return { item: it, sub: sb };
}
function plCatByItem(cat: unknown, item: string, sub: string): string {
  if (item === "旅費交通費" && /通勤手当/.test(sub)) return "L";   // MF: 旅費交通費の補助科目『通勤手当』は人件費(L)
  return PL_ITEM_CAT_FINAL[item] ?? plCatForEntries(cat, item);
}
function plCatForEntries(cat: unknown, item: string): string {
  const s = String(cat ?? "").trim().toUpperCase().replace(/[Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  if (["S", "F", "L", "A", "R", "O", "X"].includes(s)) return s;
  if (/^F|仕入|原価/.test(s)) return "F"; if (/^L|人件/.test(s)) return "L"; if (/^A|広告/.test(s)) return "A"; if (/^R|家賃|賃料/.test(s)) return "R";
  if (/仕入/.test(item)) return "F"; if (/給料|雑給|人件費|法定福利|通勤|役員報酬|賞与/.test(item)) return "L";
  if (/広告|販促|販売促進/.test(item)) return "A"; if (/家賃|賃料|地代|リース/.test(item)) return "R";
  return "O";
}
// stg_plには来ても取り込まない自動行のsource（その行はSupabaseが正本で、pl_entriesへ直接書かれる。2026-10-13〜）。ここを増やすときは取込側・既存行の洗い替え側の両方に効く。
//   スポット人件費・店舗間移動・仕入高差額調整＝Supabase正本（spot_entries / cost_transfer_*）／請求書由来の確定行＝pl-fee-reflect が pl_entries へ直接書く（Q-C3・担当C・2026-10-21〜）
//   法定福利費＝社員給与賞与×15%の自動計算（kd_labor_refresh）が正。請求書を店舗へ割ったシート行は二重になるので取り込まない（2026-11-27 社長決定）
const PL_AUTO_IGNORE_SOURCES = ["自動｜スポット人件費", "店舗間移動", "自動｜仕入高差額調整", "自動｜請求書", "自動｜法定福利費"];
// ============== 業務委託精算書→pl_entries 直接取り込み（担当A・2026-11-27） ==============
// 従来は 精算書→GAS→DB_PL(シート)→BigQuery→autoSyncFromStgPl の順で、途中で補助科目が別の行のものにずれていた。
// app_secrets.pl_seisan_direct_from='YYYY-MM' があるときだけ、その月以降は精算の窓口(seisan-api)から直接取り込む（無ければ何もしない＝従来どおり）。
// 担当C との合意: 取得は sd_apiCategorizedLines（集計の決まりは窓口側が正）・結果の記録は sd_apiMarkPlSynced・
// 未振込／該当なし／取得失敗の店舗×月は今の行を消さずに残す。戻し方: 旗を消す（次の同期で従来どおりシートから入る）。
// 呼び出し回数の上限（2026-11-27）: 関数から関数への呼び出しは1回の実行あたり60秒に30回まで（超えると失敗する）。そのため
//   ①読み取りは1回の実行で24回まで。収まる間は当月と前2か月を毎回＋それより古い月を1か月ずつ順番に読む（6店舗まで）
//     収まらないとき（2026-11-30 店舗の追加に対応）: 7〜8店舗=当月と前月を毎回＋残りを1か月ずつ順番／9〜12店舗=当月を毎回＋残りを1か月ずつ順番
//   ②反映記録は状態が変わるときだけ呼ぶ（成功=記録なし/失敗のとき・失敗=毎回）。残り回数を超える分は次の回へ回す
//   （請求書側の表示は記録の有無とokだけで決まる＝seisan-api getLines）
const SEISAN_API_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/seisan-api`;
const SEISAN_MAX_CALLS = 26;   // 上限30に対する余裕（他の呼び出し分）
const SEISAN_MAX_READS = 24;   // うち読み取りの上限。残りは反映記録(sd_apiMarkPlSynced)に使う
// 今回読む月を選ぶ。all=対象の全月(昇順)・turn=順番に読むための通し番号（実行のたびに1増える）。選ばなかった月の行は変えない
function seisanPickMonths(all: string[], recentFrom: string, stores: number, turn: number): string[] {
  const perRun = Math.floor(SEISAN_MAX_READS / stores);
  const recent = all.filter((ym) => ym >= recentFrom), older = all.filter((ym) => ym < recentFrom);
  if (recent.length + (older.length ? 1 : 0) <= perRun) return older.length ? [older[turn % older.length], ...recent] : recent;
  const fixed = recent.slice(recent.length - Math.max(0, Math.min(perRun - 1, 2)));
  const pool = all.filter((ym) => !fixed.includes(ym));
  const picked = pool.length && perRun > fixed.length ? [pool[turn % pool.length]] : [];
  return [...picked, ...fixed].sort();
}
async function plSeisanDirectFrom(sb: any): Promise<string> {
  const { data, error } = await sb.from("app_secrets").select("value").eq("key", "pl_seisan_direct_from").maybeSingle();
  if (error) throw new Error("app_secretsの読み取りに失敗: " + error.message);   // 読めないまま進めるとシート取込と二重の正本になる
  const v = String(data?.value ?? "").trim();
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : "";
}
async function seisanCall(fn: string, args: unknown[]): Promise<any> {
  const res = await fetch(SEISAN_API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ fn, args }), signal: AbortSignal.timeout(30000) });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.ok) throw new Error(`${fn} 失敗(HTTP ${res.status}): ${String(j?.error ?? "").slice(0, 200)}`);
  return j.result;
}
async function seisanDirectSync(sb: any, dry = false, fromOverride?: string): Promise<any> {
  const from = (dry && fromOverride) ? fromOverride : await plSeisanDirectFrom(sb);
  if (!from) return { ok: true, skipped: "off" };
  const runId = dry ? "dry" : await startRun(sb, "kd_pl_seisan_direct");
  const marks: { name: string; ym: string; ok: boolean; error: string }[] = [];
  const token = Deno.env.get("PL_SYNC_TOKEN") ?? "";
  let calls = 0, errors = 0, markFailed = 0, markDeferred = 0, markError = "";
  const mark = async () => {   // 記録の失敗で本処理は止めない
    if (!marks.length) return;
    const { data, error } = await sb.from("settle_pl_sync_logs").select("store,month,ok");   // 読むだけ。読めなければ全部を対象にする
    const okNow = new Set<string>(error ? [] : (data ?? []).filter((g: any) => g.ok).map((g: any) => `${g.store}|${g.month}`));
    const need = marks.filter((m) => !m.ok || !okNow.has(`${m.name}|${m.ym}`)).sort((a, b) => Number(a.ok) - Number(b.ok) || b.ym.localeCompare(a.ym));
    const room = Math.max(0, SEISAN_MAX_CALLS - calls);
    markDeferred = Math.max(0, need.length - room);
    for (const m of need.slice(0, room)) {
      try { const r = await seisanCall("sd_apiMarkPlSynced", [token, m.name, m.ym, { ok: m.ok, syncedAt: new Date().toISOString(), error: m.error }]); if (r?.ok === false) { markFailed++; markError ||= String(r?.error ?? ""); } }
      catch (e) { markFailed++; markError ||= String(e).slice(0, 150); }
    }
  };
  try {
    if (!token) throw new Error("PL_SYNC_TOKENが未設定です");
    const [ss, st] = await Promise.all([
      sb.from("settle_stores").select("name,store_id,sort_order").order("sort_order"),
      sb.from("stores").select("id,name,seisan_pl_categories_target"),
    ]);
    if (ss.error || st.error) throw new Error("店舗の読み取りに失敗: " + (ss.error ?? st.error).message);
    const target = new Map<string, string>((st.data ?? []).filter((x: any) => x.seisan_pl_categories_target).map((x: any) => [x.id, x.name]));
    const stores: { name: string; store_id: string; label: string }[] = (ss.data ?? []).filter((x: any) => x.store_id && target.has(x.store_id)).map((x: any) => ({ name: x.name, store_id: x.store_id, label: target.get(x.store_id)! }));
    if (!stores.length) throw new Error("精算の対象店舗がありません");
    type Row = { year_month: string; store_id: string | null; item: string; category: string; amount: number; memo: string; sub_item: string; source: string };
    const old: Row[] = (await fetchAll((f, t) => sb.from("pl_entries").select("id,year_month,store_id,item,category,amount,memo,sub_item,source")
      .is("deleted_at", null).eq("source", PL_SEISAN_CAT_MEMO).gte("year_month", from).order("id").range(f, t))) as Row[];
    const nowYm = jstToday().slice(0, 7);
    const all = new Set<string>(old.map((x) => x.year_month));
    for (let ym = from; ym <= nowYm;) { all.add(ym); const [y, m] = ym.split("-").map(Number); ym = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`; }
    const [ny, nm] = nowYm.split("-").map(Number);
    const recentFrom = new Date(Date.UTC(ny, nm - 3, 1)).toISOString().slice(0, 7);   // 当月と前2か月
    // 通し番号は過去の実行回数（時刻で回すと、決まった間隔の実行で同じ月ばかり読むことがあるため）
    const cnt = await sb.from("kd_sync_runs").select("id", { count: "exact", head: true }).eq("job", "kd_pl_seisan_direct");
    if (cnt.error) throw new Error("実行回数の読み取りに失敗: " + cnt.error.message);
    const months = seisanPickMonths([...all].sort(), recentFrom, stores.length, cnt.count ?? 0);
    if (!months.length || months.length * stores.length > SEISAN_MAX_READS) throw new Error(`対象が多すぎます（店舗${stores.length}）。呼び出し上限の見直しが必要です`);
    // 2026-12-03: 日次取込の仕入(cost_auto)がある店舗×月（黒霧屋 新横浜）は、精算書にあるインフォマート請求書の仕入高をPLへ取り込まない。
    // PLの原価＝日次取込＋明細なので、取り込むと二重になる（請求書との差は「仕入高の置き換え」の調整行で反映する）。
    // 判定はインフォマート請求書のその店舗の仕入高の補助科目（取引先）との一致。インフォマート以外の仕入や、日次取込が無い店舗は従来どおり取り込む。
    const daily = new Set<string>(); const imSubs = new Map<string, Set<string>>(); let skippedInfomart = 0;
    {
      const ids = stores.map((x) => x.store_id);
      const dm = await sb.from("kd_pl_monthly_summary").select("store_id,year_month,cost_auto").in("store_id", ids).in("year_month", months).gt("cost_auto", 0);
      if (dm.error) throw new Error("日次の仕入の読み取りに失敗: " + dm.error.message);   // 読めないまま進めると二重になり得る
      for (const x of dm.data ?? []) daily.add(`${x.year_month}|${x.store_id}`);
      const iv = await sb.from("invoices").select("target_year_month,journal_draft").eq("intake_source", "infomart").neq("invoice_status", "cancelled").in("target_year_month", months.map((m) => `${m}-01`)).limit(2000);
      if (iv.error) throw new Error("インフォマート請求書の読み取りに失敗: " + iv.error.message);
      for (const x of (iv.data ?? []) as any[]) {
        for (const l of x.journal_draft?.debit_lines ?? []) {
          const sub = String(l?.debit?.sub_account ?? "").trim();
          if (l?.debit?.account !== "仕入高" || !l.store_id || !sub) continue;
          const k = `${String(x.target_year_month).slice(0, 7)}|${l.store_id}`;
          (imSubs.get(k) ?? imSubs.set(k, new Set()).get(k)!).add(sub.normalize("NFKC"));
        }
      }
    }
    const fresh: Row[] = []; const replaced = new Set<string>(); const status: { month: string; store: string; status: string; rows?: number }[] = [];
    for (const ym of months) {
      const results = await Promise.all(stores.map(async (s) => {
        try { return { s, r: await seisanCall("sd_apiCategorizedLines", [token, s.name, ym]), err: "" }; }
        catch (e) { return { s, r: null as any, err: String(e) }; }
      }));
      for (const { s, r, err } of results) {
        calls++;
        if (err) { errors++; status.push({ month: ym, store: s.label, status: "取得失敗（今の行を残す）" }); marks.push({ name: s.name, ym, ok: false, error: err.slice(0, 200) }); continue; }
        if (!(r?.found === true && r?.paid === true && Array.isArray(r?.lines))) {
          status.push({ month: ym, store: s.label, status: r?.found === false ? "店舗なし（残す）" : r?.paid === false ? "未振込（残す）" : "明細なし（残す）" }); continue;
        }
        replaced.add(`${ym}|${s.store_id}`);
        for (const line of r.lines) {
          const nz = plNormalizeItem(String(line.account ?? "").trim(), String(line.subAccount ?? ""));
          const amount = Number(line.amountEx);
          if (!nz.item || !Number.isFinite(amount)) throw new Error(`窓口の行が不正です（${s.label} ${ym}）`);
          if (plIsBalanceSheet(nz.item)) continue;   // BS科目はPLに入れない
          const dk = `${ym}|${s.store_id}`;
          if (nz.item === "仕入高" && daily.has(dk) && [...(imSubs.get(dk) ?? [])].some((n) => String(nz.sub).normalize("NFKC").includes(n))) { skippedInfomart++; continue; }
          fresh.push({ year_month: ym, store_id: s.store_id, item: nz.item, category: plCatByItem(plSeisanGuessCat(String(line.account).trim()), nz.item, nz.sub), amount, memo: PL_SEISAN_CAT_MEMO, sub_item: nz.sub, source: PL_SEISAN_CAT_MEMO });
        }
        status.push({ month: ym, store: s.label, status: "精算書から取込", rows: r.lines.length });
        marks.push({ name: s.name, ym, ok: true, error: "" });
      }
    }
    if (calls && errors === calls) throw new Error("精算の窓口がすべて失敗しました（認証・停止の疑い）");
    // 月単位で入れ替えるので、取り込まなかった店舗×月の今の行もそのまま含める
    const next: Row[] = [...fresh, ...old.filter((x) => !replaced.has(`${x.year_month}|${x.store_id}`))];
    const sig = (x: Row) => [x.store_id ?? "", x.item, x.category, Number(x.amount), x.memo, x.sub_item ?? ""].join("\u0001");
    const changed: string[] = [], blocked: string[] = [];
    for (const ym of months) {
      const a = old.filter((x) => x.year_month === ym), b = next.filter((x) => x.year_month === ym);
      if (a.map(sig).sort().join("\u0003") === b.map(sig).sort().join("\u0003")) continue;
      // 安全装置: 月の行が全部消える／今の半分未満になるときは書かない
      if (a.length && (!b.length || b.length < a.length * 0.5)) { blocked.push(ym); continue; }
      changed.push(ym);
    }
    let result: any = { inserted: 0, updated: 0, deleted: 0 };
    let diff: any = undefined;
    if (dry) {
      const group = (list: Row[]) => { const m = new Map<string, { amount: number; subs: string[] }>(); for (const x of list) { const k = `${x.year_month}|${x.store_id}|${x.item}`; const g = m.get(k) ?? { amount: 0, subs: [] }; g.amount += Number(x.amount); g.subs.push(`${x.sub_item || "（空欄）"}=${Number(x.amount)}`); m.set(k, g); } return m; };
      const go = group(old), gn = group(next); const label = new Map(stores.map((s) => [s.store_id, s.label]));
      const items: any[] = [];
      for (const k of [...new Set([...go.keys(), ...gn.keys()])].sort()) {
        const o = go.get(k), n = gn.get(k); const os = (o?.subs ?? []).sort().join(" / "), ns = (n?.subs ?? []).sort().join(" / ");
        if (os === ns) continue;
        const [ym, sid, item] = k.split("|");
        items.push({ month: ym, store: label.get(sid) ?? sid, item, before: os, after: ns, amount_diff: (n?.amount ?? 0) - (o?.amount ?? 0) });
      }
      diff = { old_rows: old.length, new_rows: next.length, old_total: old.reduce((t, x) => t + Number(x.amount), 0), new_total: next.reduce((t, x) => t + Number(x.amount), 0), items };
    } else if (changed.length) {
      const { data, error } = await sb.rpc("pl_entries_bulk_upsert", { p_rows: next.filter((x) => changed.includes(x.year_month)).map(({ year_month, store_id, item, category, amount, memo, sub_item, source }) => ({ year_month, store_id, item, category, amount, memo, sub_item, source })),
        p_mode: "replace_source", p_dry_run: false, p_actor: "seisan-direct", p_scope: changed.map((year_month) => ({ source: PL_SEISAN_CAT_MEMO, year_month })) });
      if (error) throw new Error("pl_entries_bulk_upsert失敗: " + error.message);
      if (!data?.ok) throw new Error("精算書の取込を検証が拒否: " + JSON.stringify(data?.errors ?? data?.error).slice(0, 300));
      result = data;
    }
    if (dry) return { ok: true, dry: true, from, read_months: months, changed_months: changed, blocked_months: blocked, errors, skipped_infomart_siire: skippedInfomart, status, diff };
    for (const m of marks) if (m.ok && blocked.includes(m.ym)) { m.ok = false; m.error = "PLの行が大きく減るため反映を止めました（担当Aが確認）"; }
    await mark();
    const note = [errors ? `取得失敗${errors}件` : "", blocked.length ? `行が大きく減るため止めた月: ${blocked.join("、")}` : "", markFailed ? `反映記録の失敗${markFailed}件: ${markError}` : "", markDeferred ? `反映記録を次の回へ${markDeferred}件` : ""].filter(Boolean).join(" / ");
    const ok = !errors && !blocked.length;
    await finishRun(sb, runId, ok, next.length, note || undefined, "kd_pl_seisan_direct");
    return { ok, from, read_months: months, calls, changed_months: changed, blocked_months: blocked, errors, skipped_infomart_siire: skippedInfomart, mark_failed: markFailed, mark_deferred: markDeferred, ...result };
  } catch (e) {
    if (!dry) {
      for (const m of marks) if (m.ok) { m.ok = false; m.error = String(e).slice(0, 200); }
      await mark();
      await finishRun(sb, runId, false, 0, String(e), "kd_pl_seisan_direct");
    }
    throw e;
  }
}

// pl_ignore_invoice_gas_from の月以降は、請求書の経費は pl_entries への直接書き込み（自動｜請求書）が正。シートの「自動｜<科目>」行は
// 取り込まず、残っている行は入れ替えで消える（2026-11-28 社長承認: 直接反映と同額の行が残り二重になっていた）。下は請求書由来でないので従来どおり取り込む。
const PL_SHEET_KEEP_SOURCES = ["自動｜支払利息", "自動｜精算書"];
// ハイブリッド同期: stg_pl(GAS bqGetPL)の「自動連携行」だけを正本pl_entriesへ反映（(source×年月)単位のreplace_source）。
// 手入力(source='手入力')には触れない。内容が変わった(source×年月)だけを入れ替える（毎時回しても履歴・ソフト削除行が増えない）。
// 安全装置: 既存の自動行が20行以上で、今回の自動行が半分未満なら（取得の部分応答の疑い）中止。
// 運営委託費の補助科目＝その月の業務委託先の会社名（2026-11-28 社長指定。例: 株）FAM Dining）。シートのG列は行ずれで別の内訳が混ざるので使わない。
// 委託先は精算の店舗マスタ（担当C の settle_client_at・月ごとの切替に対応・読むだけ）。引けない店舗は空欄。
const PL_SEISAN_FEE_SOURCE = "運営委託費（自動計上）";
async function consigneeSubLoader(sb: any): Promise<(storeId: string | null, ym: string) => Promise<string>> {
  const { data, error } = await sb.from("settle_stores").select("store_key,store_id");
  if (error) throw new Error("settle_storesの読み取りに失敗: " + error.message);
  const keyById = new Map<string, string>((data ?? []).filter((x: any) => x.store_id).map((x: any) => [x.store_id, x.store_key]));
  const cache = new Map<string, string>();
  return async (storeId, ym) => {
    const key = storeId ? keyById.get(storeId) : undefined;
    if (!key) return "";
    const k = `${key}|${ym}`;
    if (!cache.has(k)) {
      const r = await sb.rpc("settle_client_at", { p_key: key, p_month: ym });
      if (r.error) throw new Error("委託先の取得に失敗: " + r.error.message);   // 空欄で上書きしないよう中止する
      cache.set(k, String(r.data ?? "").trim().replace("株式会社", "株）").replace("有限会社", "有）").replace("合同会社", "合）"));
    }
    return cache.get(k)!;
  };
}

// シートからの取り込みを止める(source×年月)の一覧。app_secrets.pl_sheet_frozen='自動｜<科目>@YYYY-MM,…'（無ければ何もしない）。
// 二重などを pl_entries で直した月が、毎時の同期で元に戻らないようにする（2026-11-28・担当A）。戻し方: 値から外す（次の同期でシートの内容に戻る）。
async function plSheetFrozen(sb: any): Promise<Set<string>> {
  const { data, error } = await sb.from("app_secrets").select("value").eq("key", "pl_sheet_frozen").maybeSingle();
  if (error) throw new Error("app_secretsの読み取りに失敗: " + error.message);   // 読めないまま進めると直した行がシートの内容に戻る
  return new Set<string>(String(data?.value ?? "").split(",").map((x) => x.trim()).filter(Boolean));
}

// 請求書由来のシート行は補助科目(G列)が行ずれするので、請求書の反映記録の補助科目を使う（2026-11-28 社長承認・担当A。記録は読むだけ）。
// 月×店舗×科目×金額が一致する記録の補助科目が1つに決まるときだけ置き換える。決まらない行はシートのまま。
async function invoiceSubLoader(sb: any): Promise<(ym: string, storeId: string | null, item: string, amount: number) => string | null> {
  const list = await fetchAll((f, t) => sb.from("invoice_pl_reflections").select("id,invoice_id,account_name,sub_account_name,year_month,allocations").order("id").range(f, t));
  const sums = new Map<string, number>();   // 請求書×月×店舗×科目×補助科目 の合計
  for (const r of list) {
    const ym = String(r.year_month ?? "").slice(0, 7); const item = plNormalizeItem(String(r.account_name ?? "").trim(), "").item;
    for (const a of Array.isArray(r.allocations) ? r.allocations : []) {
      const k = [r.invoice_id, ym, a?.store_id ?? "", item, String(r.sub_account_name ?? "").trim()].join("\u0001");
      sums.set(k, (sums.get(k) ?? 0) + num(a?.amount));
    }
  }
  const subs = new Map<string, Set<string>>();
  for (const [k, amt] of sums) {
    const [, ym, sid, item, sub] = k.split("\u0001"); const key = [ym, sid, item, amt].join("\u0001");
    (subs.get(key) ?? subs.set(key, new Set<string>()).get(key)!).add(sub);
  }
  return (ym, storeId, item, amount) => {
    const hit = storeId && amount ? subs.get([ym, storeId, item, amount].join("\u0001")) : undefined;
    return hit && hit.size === 1 ? [...hit][0] : null;
  };
}

async function autoSyncFromStgPl(sb: any, dry = false, ignoreFromOverride?: string): Promise<any> {
  const runId = dry ? "dry" : await startRun(sb, "kd_pl_auto_sync");
  try {
    const res = await dashAuthed(sb, "bqGetPL");
    if (!res.ok) throw new Error("bqGetPL取得に失敗: " + (res.error ?? ""));
    const raw: any[][] = res.sheets?.PL ?? [];
    const maps = await loadStoreMaps(sb);
    const unresolved = new Set<string>(); let badYm = 0; let ignoredInvoiceGas = 0; let ignoredBs = 0;
    // 請求書由来のPL確定行をpl_entriesへ直接書く切替（担当C・Q-C3）後は、旧GAS(writePlFee)が出す「補助科目に『外部連携:』を含む」行を取り込まない。
    // app_secrets.pl_ignore_invoice_gas_from='YYYY-MM' を入れた時点から有効（その年月以降の行が対象）。未設定なら何もしない。切替の連絡があるまで入れない。
    let ignoreFrom = ignoreFromOverride ?? "";
    if (!ignoreFrom) { const { data: ig } = await sb.from("app_secrets").select("value").eq("key", "pl_ignore_invoice_gas_from").maybeSingle(); ignoreFrom = (ig?.value ?? "").trim(); }
    // 精算書の直接取り込み(seisanDirectSync)の月は、シート由来を新旧の両側で対象外にする（片側だけだと行が消える）
    const directFrom = await plSeisanDirectFrom(sb);
    // 固定した(source×年月)も同じ扱い（シートから入れず、今の行も入れ替えない＝pl_entries側で直した内容が残る）
    const frozen = await plSheetFrozen(sb);
    const isDirect = (source: string, ym: string) => (!!directFrom && source === PL_SEISAN_CAT_MEMO && ym >= directFrom) || frozen.has(`${source}@${ym}`);
    type R = { year_month: string; store_id: string | null; item: string; category: string; amount: number; memo: string; sub_item: string; source: string };
    const rows: R[] = [];
    const consigneeSub = await consigneeSubLoader(sb);
    const invoiceSub = await invoiceSubLoader(sb); let subFromInvoice = 0;
    for (let r = 1; r < raw.length; r++) {
      const row = raw[r] ?? [];
      const memo = String(row[5] ?? "").trim(); const source = plAutoSourceOf(memo);
      if (!source || PL_AUTO_IGNORE_SOURCES.includes(source)) continue;   // 仕入高差額調整・店舗間移動もSupabaseが正本（cost_transfer_*・2026-10-13）   // スポット人件費はSupabase正本(spot_entries)から作る（2026-10-13）
      const ym = ymOf(row[0]); if (!ym) { badYm++; continue; }
      if (isDirect(source, ym)) continue;
      // 対象は pl-fee-reflect 系の旧GAS行＝source が「自動｜<科目>」。広告費の自動計上（媒体販促費（自動計上））や運営委託費（自動計上）も補助科目に『外部連携:』を持つが、請求書のpl直接書込の対象外なので無視しない
      if (ignoreFrom && /^\d{4}-\d{2}$/.test(ignoreFrom) && ym >= ignoreFrom && source.startsWith("自動｜") && !PL_SHEET_KEEP_SOURCES.includes(source)) { ignoredInvoiceGas++; continue; }
      const nm = String(row[1] ?? "").trim(); let sid: string | null = null;
      if (nm) { const hit = lookupStore(maps, nm); if (!hit) { unresolved.add(nm); continue; } sid = hit.store_id; }
      const item0 = String(row[2] ?? "").trim() || "(未分類)";
      const sub0 = (source === "店舗間移動" || source === "媒体販促費（自動計上）") ? "" : source === PL_SEISAN_FEE_SOURCE ? await consigneeSub(sid, ym) : String(row[6] ?? "");
      const nz = plNormalizeItem(item0, sub0); const item = nz.item;
      if (plIsBalanceSheet(item)) { ignoredBs++; continue; }   // 前払費用などのBS科目はPLに入れない（2026-11-28 社長指示・担当Cと同じ判定）
      const fixed = source.startsWith("自動｜") && !PL_SHEET_KEEP_SOURCES.includes(source) ? invoiceSub(ym, sid, item, num(row[4])) : null;
      if (fixed !== null) { nz.sub = fixed; subFromInvoice++; }
      rows.push({ year_month: ym, store_id: sid, item, category: plCatByItem(row[3], item, nz.sub), amount: num(row[4]), memo, sub_item: nz.sub, source });   // 店舗間移動・媒体販促費（自動計上）は補助科目を持たない（2026-10-14: 後者はG列に別連携の「PayPay　外部連携:ID」が混入して表示された）（シートのG列に別連携の「名前　外部連携:ID」が混入していたため無視する・2026-10-13）
    }
    const old = (await fetchAll((f, t) => sb.from("pl_entries").select("id,year_month,store_id,item,category,amount,memo,sub_item,source")
      .is("deleted_at", null).neq("source", "手入力").not("source", "in", `(${PL_AUTO_IGNORE_SOURCES.map((x) => `"${x}"`).join(",")})`).order("id").range(f, t)))
      .filter((x: any) => !isDirect(x.source, x.year_month));
    if (old.length >= 20 && rows.length < old.length * 0.5) throw new Error(`自動行が${rows.length}件（既存${old.length}件の半分未満）のため中止（部分応答の疑い）`);
    const sig = (x: any) => [x.store_id ?? "", x.item, x.category, Number(x.amount), x.memo, x.sub_item ?? ""].join("\u0001");
    const group = (list: any[]) => { const m = new Map<string, string[]>(); for (const x of list) { const k = `${x.source}\u0002${x.year_month}`; (m.get(k) ?? m.set(k, []).get(k)!).push(sig(x)); } for (const v of m.values()) v.sort(); return m; };
    const gNew = group(rows), gOld = group(old);
    const changed = new Set<string>();
    for (const [k, v] of gNew) if ((gOld.get(k) ?? []).join("\u0003") !== v.join("\u0003")) changed.add(k);
    for (const k of gOld.keys()) if (!gNew.has(k)) changed.add(k);
    if (dry) {   // 検証用: 書かずに差分だけ返す
      const bySrc: Record<string, number> = {}; for (const x of rows) bySrc[x.source] = (bySrc[x.source] ?? 0) + 1;
      return { ok: true, dry: true, auto_rows: rows.length, sub_from_invoice: subFromInvoice, ignored_bs: ignoredBs, ignored_invoice_gas: ignoredInvoiceGas, ignore_from: ignoreFrom || null, existing_auto: old.length, changed_groups: changed.size, changed_sample: [...changed].slice(0, 12).map((k) => k.replace("\u0002", " / ")), by_source: bySrc, unresolved: [...unresolved], bad_ym: badYm };
    }
    let result: any = { inserted: 0, updated: 0, deleted: 0 };
    if (changed.size) {
      const payload = rows.filter((x) => changed.has(`${x.source}\u0002${x.year_month}`));
      const scope = [...changed].map((k) => { const [source, year_month] = k.split("\u0002"); return { source, year_month }; });
      const { data, error } = await sb.rpc("pl_entries_bulk_upsert", { p_rows: payload, p_mode: "replace_source", p_dry_run: false, p_actor: "auto-sync", p_scope: scope });
      if (error) throw new Error("pl_entries_bulk_upsert失敗: " + error.message);
      if (!data?.ok) throw new Error("自動行の取込を検証が拒否: " + JSON.stringify(data?.errors ?? data?.error).slice(0, 300));
      result = data;
    }
    for (const nm of unresolved) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "pl_entries", p_kind: "store", p_raw_name: nm }); } catch (_) { /* noop */ }
    }
    const note = [unresolved.size ? `店舗名未対応(取込せず): ${[...unresolved].join("、")}` : "", badYm ? `年月不正で除外${badYm}行` : "", ignoredBs ? `BS科目で除外${ignoredBs}行` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, rows.length, note || undefined);
    return { ok: true, auto_rows: rows.length, sub_from_invoice: subFromInvoice, ignored_bs: ignoredBs, ignored_invoice_gas: ignoredInvoiceGas, changed_groups: changed.size, ...result, unresolved: [...unresolved], bad_ym: badYm };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_pl_auto_sync");
    throw e;
  }
}

async function bqGetPLRows(sb: any, opts: { skipAuto?: boolean } = {}): Promise<any[][]> {
  const { data: flag } = await sb.from("app_secrets").select("value").eq("key", "pl_source").maybeSingle();
  if ((flag?.value ?? "").trim() === "entries") {
    if (!opts.skipAuto) {
      await autoSyncFromStgPl(sb);   // 手入力=正本(pl_entries) / 自動行=stg_plから取り込み（ハイブリッド）
      // 精算書は直接取り込み（旗が無ければ何もしない）。失敗してもPLの集計は今ある行で続ける（失敗はkd_sync_runsと通知に残る）
      try { await seisanDirectSync(sb); } catch (e) { console.error("seisanDirectSync", String(e)); }
    }
    const { data: st } = await sb.from("stores").select("id,name,dash_store_name");
    const nameById = new Map<string, string>((st ?? []).map((x: any) => [x.id, String(x.dash_store_name || x.name || "")]));
    const rows = await fetchAll((f, t) => sb.from("pl_entries").select("id,year_month,store_id,item,category,amount,memo,sub_item,source")
      .is("deleted_at", null).order("id").range(f, t));
    const out: any[][] = [["年月", "店舗名", "勘定科目", "区分", "金額", "メモ", "補助科目"]];
    for (const r of rows) {
      out.push([r.year_month, r.store_id ? (nameById.get(r.store_id) ?? "") : "", r.item, r.category, Number(r.amount) || 0,
        r.source && r.source !== "手入力" ? r.source : (r.memo ?? ""), r.sub_item ?? ""]);
    }
    return out;
  }
  const res = await dashAuthed(sb, "bqGetPL");
  if (!res.ok) throw new Error("bqGetPL取得に失敗: " + (res.error ?? ""));
  return (res.sheets?.PL ?? []) as any[][];
}
// 年月セルの揺れ吸収（"2026/09"・"2026-09"・"2026/9/1"・Date型セルのtoString "Tue Sep 01 2026 00:00:00 GMT+0900 ..."）。
// stg_loan_principal.year_monthはSTRINGで、シートのDateセルがそのまま文字列化されることがある（9/2にfact_daily_storeで
// 発生したのと同種）ため、単純な先頭7文字では拾えない。
function ymOf(v: unknown): string | null {
  const s = String(v ?? "").trim();
  const m = s.match(/^(\d{4})\s*[年\/\-\.]\s*(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}`;
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 7);
}
// 借入返済元金（stg_loan_principal）。列: 年月,店舗,法人,元金額,メモ（tori-dashboard/gas/Code.gs bqGetLoanPrincipal）
async function bqGetLoanRows(sb: any): Promise<any[][]> {
  const res = await dashAuthed(sb, "bqGetLoanPrincipal");
  if (!res.ok) throw new Error("bqGetLoanPrincipal取得に失敗: " + (res.error ?? ""));
  return (res.sheets?.["借入返済元金"] ?? Object.values(res.sheets ?? {})[0] ?? []) as any[][];
}
const COMMON_STORE_KEY = "00000000-0000-0000-0000-000000000000"; // 全社共通経費行（store_id=NULL）のupsertキー用センチネル

async function refreshPlMonthly(sb: any, body: any = {}) {
  const runId = await startRun(sb, "kd_pl_monthly_summary");
  try {
    const { idByName, corpByStoreId } = await loadStoreMaps(sb);
    const rawRows = await bqGetPLRows(sb, { skipAuto: body?.skipAuto === true });
    const unmatched = new Set<string>();
    type Bucket = {
      store_id: string | null; year_month: string;
      cost_manual: number; labor_manual: number; ad_manual: number; rent: number; other: number;
      breakdown: Record<string, Record<string, number>>; // {F:{勘定科目:金額},...}
      seisanSynced: Record<string, number>; // {F:n,L:n,...}（bqGetPLのmemo=自動｜精算書だけの内訳。裏付け用・加算禁止）
      seisanPending: number; seisanPendingBreakdown: Record<string, number>; // invoice_pl_reflectionsのDB_PL未反映分（後段で合流）
      loan: number; // 借入返済元金（PL費用ではない・後段で合流）
    };
    const newBucket = (storeId: string | null, ym: string): Bucket => ({
      store_id: storeId, year_month: ym, cost_manual: 0, labor_manual: 0, ad_manual: 0, rent: 0, other: 0,
      breakdown: {}, seisanSynced: {}, seisanPending: 0, seisanPendingBreakdown: {}, loan: 0,
    });
    const byKey = new Map<string, Bucket>();
    for (let r = 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      const ym = String(row[0] ?? "").trim().replace(/\//g, "-").slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      const storeName = String(row[1] ?? "").trim();
      const item = String(row[2] ?? "").trim() || "(未分類)";
      const cat = plCatOf(row[3]);
      const amount = num(row[4]);
      const memo = String(row[5] ?? "").trim();
      let storeId: string | null = null;
      if (storeName) {
        storeId = idByName.get(storeName) ?? null;
        if (!storeId) { unmatched.add(storeName); continue; } // 店舗名が解決できない行は集計に混ぜない（原則5）
      }
      const key = `${storeId ?? COMMON_STORE_KEY}|${ym}`;
      const b = byKey.get(key) ?? newBucket(storeId, ym);
      if (cat === "F") b.cost_manual += amount;
      else if (cat === "L") b.labor_manual += amount;
      else if (cat === "A") b.ad_manual += amount;
      else if (cat === "R") b.rent += amount;
      else b.other += amount;
      (b.breakdown[cat] ??= {})[item] = (b.breakdown[cat][item] ?? 0) + amount;
      if (memo === PL_SEISAN_CAT_MEMO) b.seisanSynced[cat] = (b.seisanSynced[cat] ?? 0) + amount;
      byKey.set(key, b);
    }

    // 業務委託精算書のうち、まだDB_PL/stg_plに反映されていない分（振込確定待ち/PL同期待ち）を
    // 別枠で加算（cost_manual等には含めない＝新旧突合の対象外・部分反映として表示する）。
    // 2026-09-06追加（司令塔指示: PL本番切替の条件＝この分がkd_pl_monthly_summaryで見える化されること）。
    {
      const { data: pendingRows, error: pendingErr } = await sb.from("invoice_pl_reflections")
        .select("account_name,year_month,allocations,pl_status")
        .eq("reflection_route", "seisan").in("pl_status", ["振込確定待ち", "PL同期待ち"]);
      if (pendingErr) throw new Error("invoice_pl_reflections取得に失敗: " + pendingErr.message);
      for (const r of (pendingRows ?? []) as any[]) {
        const ym = String(r.year_month ?? "").slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(ym)) continue;
        const cat = plSeisanGuessCat(String(r.account_name ?? ""));
        if (cat === "S" || cat === "X") continue; // 売上・借入返済はPL費用ではないので対象外
        for (const a of (Array.isArray(r.allocations) ? r.allocations : [])) {
          const storeId: string | null = a?.store_id ?? null;
          const amount = num(a?.amount);
          if (!storeId || !amount) continue;
          const key = `${storeId}|${ym}`;
          const b = byKey.get(key) ?? newBucket(storeId, ym);
          b.seisanPending += amount;
          b.seisanPendingBreakdown[cat] = (b.seisanPendingBreakdown[cat] ?? 0) + amount;
          byKey.set(key, b);
        }
      }
    }

    // 借入返済元金（2026-10-03追加・F2。簡易CFの返済元金欄をkd_で持つため）。取得に失敗したらこの列だけ
    // 更新しない（0で上書きして誤った数字にしない）。PL本体の更新は止めない。
    let loanOk = true; let loanRowCount = 0; let loanBadYm = 0; const loanSample: string[] = [];
    let loanRawRows: any[][] | null = null;   // 行ミラー(kd_loan_entries)用に保持
    try {
      if (body?.skipAuto === true) throw new Error("手入力の即時反映ではGASの借入取得を省く（借入列は更新しない）");
      const loanRows = await bqGetLoanRows(sb);
      loanRawRows = loanRows;
      loanRowCount = Math.max(0, loanRows.length - 1);
      for (let r = 1; r < loanRows.length; r++) {
        const row = loanRows[r];
        if (loanSample.length < 3) loanSample.push(String(row[0]).slice(0, 40));
        const ym = ymOf(row[0]);
        if (!ym) { loanBadYm++; continue; }
        const storeName = String(row[1] ?? "").trim();
        const amount = num(row[3]);
        let storeId: string | null = null;
        if (storeName) {
          storeId = idByName.get(storeName) ?? null;
          if (!storeId) { unmatched.add(storeName); continue; }
        }
        const key = `${storeId ?? COMMON_STORE_KEY}|${ym}`;
        const b = byKey.get(key) ?? newBucket(storeId, ym);
        b.loan += amount;
        byKey.set(key, b);
      }
    } catch (_) { loanOk = false; }

    // 自動売上/原価/人件費: kd_dashboard_daily_summaryを月合計。
    // 2026-10-03変更: 以前は「DB_PLに行がある店舗×月」だけを対象にしていたため、(1)DB_PL行の無い店舗×月
    // （売上はあるが手入力経費が無い月）にkd_plの行自体が作られず、(2)DB_PLから行が消えた店舗×月は
    // 古い数字のまま残り続けた。日次データがある店舗×月は必ず行を作る（手入力0円として）。
    type Auto = { sales: number; cost: number; labor: number };
    const autoByKey = new Map<string, Auto>();
    const dashRows = await fetchAll((f, t) => sb.from("kd_dashboard_daily_summary")
      .select("store_id,period_date,net_sales,cost,labor")
      .order("period_date").order("store_id").range(f, t));
    dashRows.forEach((r: any) => {
      const ym = String(r.period_date).slice(0, 7);
      const key = `${r.store_id}|${ym}`;
      const a = autoByKey.get(key) ?? { sales: 0, cost: 0, labor: 0 };
      a.sales += Number(r.net_sales) || 0; a.cost += Number(r.cost) || 0; a.labor += Number(r.labor) || 0;
      autoByKey.set(key, a);
      if (!byKey.has(key)) byKey.set(key, newBucket(r.store_id, ym));
    });

    const shiire = await loadShiireInfo(sb);   // TK-222: 無効(既定)なら何もしない
    const upserts = [...byKey.values()].map((b) => {
      // 注意: kd_dashboard_daily_summaryはop=dashboard_dailyのmonthsパラメータ分（既定2〜3ヶ月）しか
      // 保持していないため、それより古い年月はauto=undefined（sales/cost_auto/labor_autoは全てnull
      // ＝「データが無い」を正しく表す。0円だったと誤解させない）。DB_PL手入力分（cost_manual等）は
      // 何年前でも取得できるため、古い月でもF/L/A/R/O自体は正しく集計される。
      const auto = b.store_id ? autoByKey.get(`${b.store_id}|${b.year_month}`) : undefined;
      const sales = auto ? auto.sales : null;
      let costAuto = auto ? auto.cost : null;
      const laborAuto = auto ? auto.labor : null;
      // TK-222: 確定月は承認済み請求書の仕入高合計で原価(自動)を置換。未確定でも承認済みがあれば進捗(partial)だけ載せる
      const sh = shiire.enabled && b.store_id ? shiire.byKey.get(`${b.store_id}|${b.year_month}`) : undefined;
      const shiireCols: Record<string, unknown> = {};
      if (shiire.enabled) {
        if (sh && sh.confirmed && auto) {
          shiireCols.cost_auto_siire = costAuto; costAuto = sh.amount; shiireCols.shiire_status = "confirmed";
        } else if (sh && (sh.vendors > 0 || sh.confirmed)) {
          shiireCols.shiire_status = "partial"; shiireCols.cost_auto_siire = null;
        } else { shiireCols.shiire_status = null; shiireCols.cost_auto_siire = null; }
        shiireCols.shiire_vendors_approved = sh ? sh.vendors : null; shiireCols.shiire_vendors_total = sh ? sh.vendorTotal : null;
        shiireCols.shiire_invoice_amount = sh ? sh.amount : null;
      }
      const costTotal = b.store_id && costAuto != null ? costAuto + b.cost_manual : null;
      const laborTotal = b.store_id && laborAuto != null ? laborAuto + b.labor_manual : null;
      const grossProfit = sales != null && costTotal != null ? sales - costTotal : null;
      // laborTotalがnull（自動人件費データ未保持の古い月）のときはsga自体もnullにする
      // （労務費を0円扱いで販管費計を過小表示しないため）
      const sga = laborTotal != null ? laborTotal + b.ad_manual + b.rent + b.other : null;
      const operatingProfit = sales != null && costTotal != null && sga != null ? sales - costTotal - sga : null;
      return {
        store_id: b.store_id, corporation_id: b.store_id ? corpByStoreId.get(b.store_id, b.year_month) ?? null : null,
        year_month: b.year_month, sales,
        cost_auto: costAuto, cost_manual: b.cost_manual, cost_total: costTotal,
        labor_auto: laborAuto, labor_manual: b.labor_manual, labor_total: laborTotal,
        ad_manual: b.ad_manual, rent: b.rent, other: b.other,
        gross_profit: grossProfit, sga, operating_profit: operatingProfit,
        ...shiireCols,
        pl_item_breakdown: b.breakdown,
        seisan_synced_breakdown: b.seisanSynced,
        seisan_pending_total: b.seisanPending || null,
        seisan_pending_breakdown: b.seisanPendingBreakdown,
        ...(loanOk ? { loan_principal: b.loan || null } : {}),
        source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(),
        source_count: 1, sync_run_id: runId,
      };
    });
    for (let i = 0; i < upserts.length; i += 500) {
      // store_id is null（全社共通経費）はNULLを含む複合キーのためPostgRESTのupsert(onConflict)で
      // 正しく扱えず、店舗ありと分けて処理する（店舗ありはstore_id,year_monthの通常ユニーク
      // インデックスでupsert。詳細はsupabase/2026-09-06_kd_pl_media_deposit_monthly.sqlのコメント参照）。
      const withStore = upserts.slice(i, i + 500).filter((u) => u.store_id);
      const common = upserts.slice(i, i + 500).filter((u) => !u.store_id);
      if (withStore.length) {
        const { error: upErr } = await sb.from("kd_pl_monthly_summary").upsert(withStore, { onConflict: "store_id,year_month" });
        if (upErr) throw new Error("upsert失敗(店舗別): " + upErr.message);
      }
      for (const row of common) {
        // 共通経費行はstore_id is null で1年月1行。matchで既存行を探して更新、無ければ挿入。
        const { data: existing } = await sb.from("kd_pl_monthly_summary").select("id").is("store_id", null).eq("year_month", row.year_month).maybeSingle();
        if (existing) { const { error } = await sb.from("kd_pl_monthly_summary").update(row).eq("id", existing.id); if (error) throw new Error("update失敗(共通経費): " + error.message); }
        else { const { error } = await sb.from("kd_pl_monthly_summary").insert(row); if (error) throw new Error("insert失敗(共通経費): " + error.message); }
      }
    }
    const sweep = await sweepStale(sb, "kd_pl_monthly_summary", runId, upserts.length);
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_pl_monthly_summary", p_kind: "store", p_raw_name: nm }); }
      catch (_) { /* 隔離登録の失敗でリフレッシュ本体は止めない */ }
    }
    const plNote = [unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : "", sweep.deleted ? `古い行${sweep.deleted}件を洗い替え削除` : "", sweep.skipped ? `洗い替え見送り: ${sweep.skipped}` : "", loanOk ? "" : "借入元金の取得に失敗(列は更新せず)"].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, upserts.length, plNote || undefined);
    // 行ミラー（kd_pl_entries/kd_loan_entries）。同じ取得結果を再利用（GAS呼び出しを増やさない）。失敗してもPL月次の成功は変えない
    // （失敗は各job=kd_pl_entries/kd_loan_entriesのkd_sync_runs+Lark通知に出る）が、結果には含める
    const entries: Record<string, unknown> = {};
    entries.pl = await mirrorEntries(sb, "pl", rawRows);
    if (loanRawRows) entries.loan = await mirrorEntries(sb, "loan", loanRawRows);
    return { ok: true, job: "pl_monthly", rows: upserts.length, unmatched: [...unmatched], swept: sweep, loan_ok: loanOk, loan_rows: loanRowCount, loan_bad_ym: loanBadYm, loan_ym_sample: loanSample, entries, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_pl_monthly_summary");
    return { ok: false, error: String(e) };
  }
}

// ============== 行ミラー（kd_pl_entries / kd_spot_entries / kd_loan_entries / kd_media_daily・2026-10-06・担当A依頼）==============
// 経営Dが PL・媒体別売上を GAS(bqGetPL等) なしで描くための stg_* の行レベルミラー。元データは今ある取得結果をそのまま使う
// （pl_monthly/store_monthly/media_monthly が取った rows を再利用＝GAS呼び出しは増えない）。op=entries なら単独でも取れる。
// 店舗名が既知なら store_id、空=全社共通(store_id=null,store_name='')、解決できない名前は store_id=null のまま store_name を残す
// （行は絶対に落とさない＝PLが過少にならない）。解決不能な名前はkd_unresolved_namesにも報告する。
const ENTRY_META: Record<string, { job: string; table: string }> = {
  pl: { job: "kd_pl_entries", table: "kd_pl_entries" },
  spot: { job: "kd_spot_entries", table: "kd_spot_entries" },
  loan: { job: "kd_loan_entries", table: "kd_loan_entries" },
};
async function mirrorEntries(sb: any, kind: "pl" | "spot" | "loan", raw: any[][]): Promise<any> {
  const meta = ENTRY_META[kind];
  const runId = await startRun(sb, meta.job);
  try {
    const maps = await loadStoreMaps(sb);
    const unresolved = new Set<string>();
    const resolve = (nm: string): string | null => {
      if (!nm) return null;
      const hit = lookupStore(maps, nm);
      if (hit) return hit.store_id;
      unresolved.add(nm); return null;
    };
    const rows: any[] = []; let badKey = 0;
    for (let r = 1; r < raw.length; r++) {
      const row = raw[r] ?? [];
      if (kind === "pl") {   // 列: 年月,店舗名,勘定科目,区分,金額,メモ,補助科目（bqGetPL）
        const ym = ymOf(row[0]); if (!ym) { badKey++; continue; }
        const nm = String(row[1] ?? "").trim();
        rows.push({ year_month: ym, store_id: resolve(nm), store_name: nm, item: String(row[2] ?? ""), category: String(row[3] ?? ""),
          amount: num(row[4]), memo: String(row[5] ?? ""), sub_item: String(row[6] ?? "") });
      } else if (kind === "spot") {   // 列: 日付,店舗名,区分,金額,人数,メモ,入力者,入力日時,ID（bqGetSpot）
        const d = toDateStr(row[0]); if (!d) { badKey++; continue; }
        const nm = String(row[1] ?? "").trim();
        const hc = String(row[4] ?? "").trim();
        rows.push({ spot_id: String(row[8] ?? ""), work_date: d, store_id: resolve(nm), store_name: nm, kind: String(row[2] ?? ""), amount: num(row[3]),
          headcount: hc === "" ? null : num(hc), memo: String(row[5] ?? ""), entered_by: String(row[6] ?? ""), entered_at: String(row[7] ?? "") });
      } else {   // loan 列: 年月,店舗,法人,元金額,メモ（bqGetLoanPrincipal）
        const ym = ymOf(row[0]); if (!ym) { badKey++; continue; }
        const nm = String(row[1] ?? "").trim();
        rows.push({ year_month: ym, store_id: resolve(nm), store_name: nm, corp_name: String(row[2] ?? ""), principal: num(row[3]), memo: String(row[4] ?? "") });
      }
    }
    // 安全装置: 取得の部分応答・空応答で既存ミラーを空にしない（既存が20行以上で、新しい行数が既存の半分未満なら入れ替えない）
    const { count: existing } = await sb.from(meta.table).select("id", { count: "exact", head: true });
    if ((existing ?? 0) >= 20 && rows.length < (existing ?? 0) * 0.5) {
      throw new Error(`新しい${rows.length}行が既存${existing}行の半分未満のため入れ替えを中止（部分応答の疑い）`);
    }
    if (!rows.length && (existing ?? 0) > 0) throw new Error("取得結果が0行のため入れ替えを中止");
    const { data: n, error } = await sb.rpc("kd_replace_entries", { p_table: meta.table, p_rows: rows, p_run: runId });
    if (error) throw new Error("kd_replace_entries失敗: " + error.message);
    for (const nm of unresolved) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: meta.table, p_kind: "store", p_raw_name: nm }); } catch (_) { /* noop */ }
    }
    const note = [unresolved.size ? `店舗名未対応(store_id=null,名前は保持): ${[...unresolved].join("、")}` : "", badKey ? `年月/日付不正で除外${badKey}行` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, Number(n) || rows.length, note || undefined);
    return { ok: true, job: meta.job, rows: Number(n) || rows.length, unresolved: [...unresolved], bad_key: badKey };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), meta.job);
    return { ok: false, job: meta.job, error: String(e) };
  }
}
// kd_media_daily: 元=bqGetMedia(店舗名,営業日,媒体名,客数,客組数,純売上)。取得窓(months)内だけ洗い替え（窓内で今回書かれなかった行を削除）
async function mirrorMediaDaily(sb: any, raw: any[][]): Promise<any> {
  const runId = await startRun(sb, "kd_media_daily");
  try {
    const maps = await loadStoreMaps(sb);
    const unmatched = new Set<string>();
    type B = { store_id: string; biz_date: string; media_raw: string; media_name: string; guests: number; parties: number; net_sales: number; count: number };
    const by = new Map<string, B>();
    const aliasCache = new Map<string, string>();
    let minDate = "9999-12-31";
    for (let r = 1; r < raw.length; r++) {
      const row = raw[r] ?? [];
      const nm = String(row[0] ?? "").trim(); const d = toDateStr(row[1]);
      if (!nm || !d) continue;
      const hit = lookupStore(maps, nm);
      if (!hit) { unmatched.add(nm); continue; }
      const mediaRaw = String(row[2] ?? "").trim() || "(不明)";
      const key = `${hit.store_id}|${d}|${mediaRaw}`;
      const b = by.get(key) ?? { store_id: hit.store_id, biz_date: d, media_raw: mediaRaw, media_name: await resolveMediaName(sb, aliasCache, mediaRaw), guests: 0, parties: 0, net_sales: 0, count: 0 };
      b.guests += num(row[3]); b.parties += num(row[4]); b.net_sales += num(row[5]); b.count++;
      by.set(key, b);
      if (d < minDate) minDate = d;
    }
    const now = new Date().toISOString();
    const ups = [...by.values()].map((b) => ({ store_id: b.store_id, biz_date: b.biz_date, media_raw: b.media_raw, media_name: b.media_name,
      guests: b.guests, parties: b.parties, net_sales: b.net_sales, source_count: b.count, computed_at: now, sync_run_id: runId }));
    for (let i = 0; i < ups.length; i += 1000) {
      const { error } = await sb.from("kd_media_daily").upsert(ups.slice(i, i + 1000), { onConflict: "store_id,biz_date,media_raw" });
      if (error) throw new Error("upsert失敗: " + error.message);
    }
    let swept: any = { deleted: 0 };
    if (ups.length) swept = await sweepWindow(sb, "kd_media_daily", "biz_date", runId, minDate, "9999-12-31", ups.length);
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_media_daily", p_kind: "store", p_raw_name: nm }); } catch (_) { /* noop */ }
    }
    const note = [unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : "", swept.skipped ? `洗い替えスキップ: ${swept.skipped}` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, ups.length, note || undefined);
    return { ok: true, job: "kd_media_daily", rows: ups.length, from: minDate, unmatched: [...unmatched], swept };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_media_daily");
    return { ok: false, job: "kd_media_daily", error: String(e) };
  }
}
// op=gas_sync: GASのtoken認証の同期アクションを1つ叩く（BQ_LOAD_TOKEN）。許可リストのみ（現在はbqSyncPL=DB_PLシート→BQ stg_plの全置換ミラー。冪等）。
// 用途: シート側を直した後にstg_plを最新にしてからop=pl_monthlyを回す、など（2026-10-06・担当A依頼）。
const GAS_SYNC_ALLOW = ["bqSyncPL"];
async function gasSync(body: any) {
  const action = String(body.action ?? "");
  if (!GAS_SYNC_ALLOW.includes(action)) return { ok: false, error: `actionは ${GAS_SYNC_ALLOW.join("|")} のみ` };
  const tk = Deno.env.get("BQ_LOAD_TOKEN");
  if (!tk) return { ok: false, error: "BQ_LOAD_TOKENが未設定です" };
  const url = new URL(DASH_API_URL); url.searchParams.set("action", action); url.searchParams.set("token", tk);
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url.toString()); last = await res.text();
    try { const j = JSON.parse(last); return { ok: j.ok !== false, action, gas: j }; } catch (_) { /* HTML→再試行 */ }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  return { ok: false, action, error: "応答を読めませんでした: " + last.slice(0, 120) };
}

// op=entries: 行ミラーだけを単独で更新（GASの保存直後の即時反映・初回バックフィル用）。kinds=['pl','spot','loan','media']（省略=pl,spot,loan）
async function refreshEntries(sb: any, body: any) {
  const kinds: string[] = Array.isArray(body.kinds) && body.kinds.length ? body.kinds : ["pl", "spot", "loan"];
  const out: Record<string, unknown> = {};
  let ok = true;
  try {
    if (kinds.includes("pl")) { out.pl = await mirrorEntries(sb, "pl", await bqGetPLRows(sb, { skipAuto: body?.skipAuto === true })); }
    if (kinds.includes("loan")) { out.loan = await mirrorEntries(sb, "loan", await bqGetLoanRows(sb)); }
    if (kinds.includes("spot")) { out.spot = await mirrorEntries(sb, "spot", await bqGetSpotRows(sb)); }
    if (kinds.includes("ad")) out.ad = await refreshAdMonthly(sb);   // 広告費DB保存直後の即時反映（GASの kdNotifyEntries_(['ad'])）
    if (kinds.includes("media")) {
      const months = Math.max(1, Math.min(40, Number(body.months) || 3));
      out.media = await mirrorMediaDaily(sb, await bqGetMediaRows(sb, months));
    }
  } catch (e) { ok = false; out.error = String(e); }
  for (const v of Object.values(out)) if (v && typeof v === "object" && (v as any).ok === false) ok = false;
  return { ok, job: "entries", kinds, results: out };
}

// ============== TK-222 仕入高の月次確定（設計書_請求書メール自動処理 §12・2026-10-17） ==============
// 経営PLの原価(cost_auto)はinfomart-siire速報。店舗×月が「確定」（shiire_month_confirmations.confirmed=true＝担当Cが全社分承認済みと宣言）の月だけ、
// 承認済み請求書の仕入高合計（v_shiire_approved_monthly・税抜優先）で cost_auto を置換する。未確定でも承認済みがあれば shiire_status='partial'（置換せず進捗のみ）。
// 有効化: app_secrets.shiire_confirm_enabled='1'（既定は無効＝列は触らず従来の値のまま）。精算書店舗(4店舗)は仕入高が請求書に出ない前提で対象外。
type ShiireInfo = { amount: number; vendors: number; hasNet: boolean; confirmed: boolean; vendorTotal: number | null };
async function loadShiireInfo(sb: any): Promise<{ enabled: boolean; byKey: Map<string, ShiireInfo> }> {
  const { data: flag } = await sb.from("app_secrets").select("value").eq("key", "shiire_confirm_enabled").maybeSingle();
  const enabled = (flag?.value ?? "").trim() === "1";
  const byKey = new Map<string, ShiireInfo>();
  if (!enabled) return { enabled, byKey };
  const rows = await fetchAll((f, t) => sb.from("v_shiire_approved_monthly").select("store_id,year_month,vendor_id,invoice_id,net_amount,has_net")
    .order("store_id").order("year_month").order("invoice_id").range(f, t));
  const vend = new Map<string, Set<string>>();
  for (const r of rows) {
    const k = `${r.store_id}|${r.year_month}`;
    const b = byKey.get(k) ?? { amount: 0, vendors: 0, hasNet: true, confirmed: false, vendorTotal: null };
    b.amount += Number(r.net_amount) || 0; b.hasNet = b.hasNet && r.has_net !== false;
    byKey.set(k, b);
    (vend.get(k) ?? vend.set(k, new Set()).get(k)!).add(String(r.vendor_id ?? r.invoice_id));
  }
  for (const [k, v] of vend) byKey.get(k)!.vendors = v.size;
  const conf = await fetchAll((f, t) => sb.from("shiire_month_confirmations").select("store_id,year_month,confirmed,vendor_total").order("id").range(f, t));
  for (const c of conf) {
    const k = `${c.store_id}|${c.year_month}`;
    const b = byKey.get(k) ?? { amount: 0, vendors: 0, hasNet: true, confirmed: false, vendorTotal: null };
    b.confirmed = c.confirmed === true; b.vendorTotal = c.vendor_total ?? null;
    byKey.set(k, b);
  }
  return { enabled, byKey };
}
// op=shiire_preview: 読み取り専用の診断。店舗×月ごとに 速報(cost_auto)・承認済み請求書合計・n/全社・差・確定状態 を返す（確定の可否を人が判断する材料）
async function shiirePreview(sb: any, body: any) {
  const from = typeof body.from === "string" ? body.from : "2000-01";
  const rows = await fetchAll((f, t) => sb.from("v_shiire_approved_monthly").select("store_id,year_month,vendor_id,invoice_id,net_amount,has_net")
    .gte("year_month", from).order("store_id").order("year_month").order("invoice_id").range(f, t));
  const conf = await fetchAll((f, t) => sb.from("shiire_month_confirmations").select("store_id,year_month,confirmed,vendor_total").order("id").range(f, t));
  const by = new Map<string, { amount: number; vendors: Set<string>; hasNet: boolean }>();
  for (const r of rows) {
    const k = `${r.store_id}|${r.year_month}`; const b = by.get(k) ?? { amount: 0, vendors: new Set<string>(), hasNet: true };
    b.amount += Number(r.net_amount) || 0; b.vendors.add(String(r.vendor_id ?? r.invoice_id)); b.hasNet = b.hasNet && r.has_net !== false; by.set(k, b);
  }
  const confBy = new Map<string, any>(conf.map((c: any) => [`${c.store_id}|${c.year_month}`, c]));
  for (const k of confBy.keys()) if (!by.has(k)) by.set(k, { amount: 0, vendors: new Set(), hasNet: true });
  const { data: st } = await sb.from("stores").select("id,name"); const nameBy = new Map<string, string>((st ?? []).map((x: any) => [x.id, x.name]));
  const pl = await fetchAll((f, t) => sb.from("kd_pl_monthly_summary").select("store_id,year_month,cost_auto,cost_auto_siire,shiire_status").not("store_id", "is", null).gte("year_month", from).order("id").range(f, t));
  const plBy = new Map<string, any>(pl.map((x: any) => [`${x.store_id}|${x.year_month}`, x]));
  const out = [...by.entries()].map(([k, b]) => {
    const [store_id, year_month] = k.split("|"); const c = confBy.get(k); const p = plBy.get(k);
    const siire = p ? (p.cost_auto_siire ?? p.cost_auto) : null;   // 置換前の速報値
    return { store: nameBy.get(store_id) ?? store_id, year_month, invoice_amount: b.amount, vendors_approved: b.vendors.size, vendors_total: c?.vendor_total ?? null,
      confirmed: c?.confirmed === true, has_net: b.hasNet, siire_amount: siire, diff: siire != null ? b.amount - Number(siire) : null, current_status: p?.shiire_status ?? null };
  }).sort((a, b) => (a.year_month < b.year_month ? 1 : a.year_month > b.year_month ? -1 : a.store.localeCompare(b.store)));
  return { ok: true, rows: out.length, items: out.slice(0, 400) };
}

// ============== op=media_monthly: kd_media_monthly_summary ==============
async function bqGetMediaRows(sb: any, months: number): Promise<any[][]> {
  const res = await dashAuthed(sb, "bqGetMedia", { months: months + 1 });
  if (!res.ok) throw new Error("bqGetMedia取得に失敗: " + (res.error ?? ""));
  return (res.sheets?.media ?? res.sheets?.["媒体別"] ?? Object.values(res.sheets ?? {})[0] ?? []) as any[][];
}
async function resolveMediaName(sb: any, cache: Map<string, string>, raw: string): Promise<string> {
  if (cache.has(raw)) return cache.get(raw)!;
  const { data } = await sb.from("tpl_media_alias").select("canonical_media").eq("raw_media", raw).maybeSingle();
  // 注記③のとおりtpl_media_aliasは既知の表記ゆれ「修正表」であって全媒体名の正本ではないため、
  // 見つからない場合はstore名と違って隔離せず、そのままの表記を正規名として使う。
  const canonical = (data?.canonical_media ?? raw).trim() || raw;
  cache.set(raw, canonical);
  return canonical;
}
async function refreshMediaMonthly(sb: any, body: any) {
  const months = Math.max(1, Number(body.months) || 3);
  const runId = await startRun(sb, "kd_media_monthly_summary");
  try {
    const { idByName, corpByStoreId } = await loadStoreMaps(sb);
    const rawRows = await bqGetMediaRows(sb, months);
    const unmatched = new Set<string>();
    const aliasCache = new Map<string, string>();
    type Bucket = { store_id: string; year_month: string; media_name: string; net_sales: number; guests: number; parties: number; count: number };
    const byKey = new Map<string, Bucket>();
    for (let r = 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      const storeName = String(row[0] ?? "").trim();
      const dateStr = toDateStr(row[1]);
      const mediaRaw = String(row[2] ?? "").trim() || "(不明)";
      if (!storeName || !dateStr) continue;
      const storeId = idByName.get(storeName);
      if (!storeId) { unmatched.add(storeName); continue; }
      const mediaName = await resolveMediaName(sb, aliasCache, mediaRaw);
      const ym = dateStr.slice(0, 7);
      const key = `${storeId}|${ym}|${mediaName}`;
      const b = byKey.get(key) ?? { store_id: storeId, year_month: ym, media_name: mediaName, net_sales: 0, guests: 0, parties: 0, count: 0 };
      b.net_sales += num(row[5]); b.guests += num(row[3]); b.parties += num(row[4]); b.count++;
      byKey.set(key, b);
    }
    const upserts = [...byKey.values()].map((b) => ({
      store_id: b.store_id, corporation_id: corpByStoreId.get(b.store_id, b.year_month) ?? null,
      year_month: b.year_month, media_name: b.media_name,
      net_sales: b.net_sales, guests: b.guests, parties: b.parties,
      source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(),
      source_count: b.count, sync_run_id: runId,
    }));
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_media_monthly_summary").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,year_month,media_name" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_media_monthly_summary", p_kind: "store", p_raw_name: nm }); }
      catch (_) { /* noop */ }
    }
    await finishRun(sb, runId, true, upserts.length, unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : undefined);
    const mediaDaily = await mirrorMediaDaily(sb, rawRows);   // 日次ミラー(kd_media_daily)。同じ取得結果を再利用
    return { ok: true, job: "media_monthly", rows: upserts.length, unmatched: [...unmatched], media_daily: mediaDaily, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_media_monthly_summary");
    return { ok: false, error: String(e) };
  }
}

// ============== op=deposit_monthly: kd_deposit_monthly_summary ==============
async function bqGetDepositRows(sb: any): Promise<any[][]> {
  const res = await dashAuthed(sb, "bqGetDeposit");
  if (!res.ok) throw new Error("bqGetDeposit取得に失敗: " + (res.error ?? ""));
  return (res.sheets?.deposit ?? []) as any[][];
}
// 2026-12-10: 入金の元データの切替。kd_source_flags の deposit_source が 'ledger' のときだけ銀行台帳（bank_deposit_daily）から作る。
//   行が無い・読めない・'legacy' のときは、従来どおり旧入金DB（BigQuery）。切り戻しは値を 'legacy' に戻すだけ。
async function depositSource(sb: any): Promise<"legacy" | "ledger"> {
  try {
    const { data, error } = await sb.from("kd_source_flags").select("value").eq("key", "deposit_source").maybeSingle();
    if (!error && data && String(data.value) === "ledger") return "ledger";
  } catch (_) { /* 読めないときは従来の元データ */ }
  return "legacy";
}
const LEDGER_DEPOSIT_FROM = "2024-01-01";   // 旧入金DBの最古の日付に合わせる（それより前の入金は無い）
// 台帳の日次集計を、旧入金DBと同じ形の行 [店舗名, 日付, 金額, 摘要, 店舗ID] にして返す（先頭は見出し行）。
//   bank_deposit_daily は件数が多いと打ち切られるため、月ごとに呼ぶ。1日分の明細(entries)を1行ずつに戻す。
async function ledgerDepositRows(sb: any): Promise<any[][]> {
  const out: any[][] = [["店舗", "日付", "金額", "摘要", "店舗ID"]];
  const now = new Date(Date.now() + 9 * 3600e3);
  let y = Number(LEDGER_DEPOSIT_FROM.slice(0, 4)), m = Number(LEDGER_DEPOSIT_FROM.slice(5, 7));
  const endY = now.getUTCFullYear(), endM = now.getUTCMonth() + 1;
  while (y < endY || (y === endY && m <= endM)) {
    const from = `${y}-${String(m).padStart(2, "0")}-01`;
    const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
    const to = addDays(`${ny}-${String(nm).padStart(2, "0")}-01`, -1);
    const { data, error } = await sb.rpc("bank_deposit_daily", { p_from: from, p_to: to });
    if (error) throw new Error("bank_deposit_daily取得に失敗: " + error.message);
    if ((data ?? []).length >= 1000) throw new Error(`bank_deposit_daily が ${from} の月で上限に達しました（打ち切りの疑い）`);
    for (const r of data ?? []) {
      const es = Array.isArray(r.entries) && r.entries.length ? r.entries : [{ a: Number(r.amount) || 0, m: "" }];
      for (const e of es) out.push(["", String(r.deposit_date).slice(0, 10), Number(e.a) || 0, String(e.m ?? ""), r.store_id]);
    }
    y = ny; m = nm;
  }
  if (out.length < 500) throw new Error(`銀行台帳から取れた入金が少なすぎます（${out.length - 1}件）。切替は中止しました`);
  return out;
}
async function refreshDepositMonthly(sb: any) {
  const runId = await startRun(sb, "kd_deposit_monthly_summary");
  try {
    const { idByName, corpByStoreId } = await loadStoreMaps(sb);
    const depSrc = await depositSource(sb);
    const rawRows = depSrc === "ledger" ? await ledgerDepositRows(sb) : await bqGetDepositRows(sb);
    const unmatched = new Set<string>();
    type Bucket = { store_id: string; year_month: string; total: number; count: number };
    const byKey = new Map<string, Bucket>();
    // 2026-10-05追加（F2 #2）: 店舗×日の入金（kd_deposit_daily）。明細(金額・メモ)もjsonbで持つ
    type DayBucket = { store_id: string; deposit_date: string; amount: number; count: number; entries: { a: number; m: string }[] };
    const dayMap = new Map<string, DayBucket>();
    for (let r = 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      const storeName = String(row[0] ?? "").trim();
      const dateStr = toDateStr(row[1]);
      const ledgerStoreId = depSrc === "ledger" ? String(row[4] ?? "") : "";   // 台帳の行は店舗IDを持っている（店舗名では引かない）
      if ((!storeName && !ledgerStoreId) || !dateStr) continue;
      const storeId = ledgerStoreId || idByName.get(storeName);
      if (!storeId) { unmatched.add(storeName); continue; }
      const ym = dateStr.slice(0, 7);
      const key = `${storeId}|${ym}`;
      const b = byKey.get(key) ?? { store_id: storeId, year_month: ym, total: 0, count: 0 };
      b.total += num(row[2]); b.count++;
      byKey.set(key, b);
      const dk = `${storeId}|${dateStr}`;
      const db = dayMap.get(dk) ?? { store_id: storeId, deposit_date: dateStr, amount: 0, count: 0, entries: [] };
      db.amount += num(row[2]); db.count++;
      if (db.entries.length < 50) db.entries.push({ a: num(row[2]), m: String(row[3] ?? "").slice(0, 80) });
      dayMap.set(dk, db);
    }

    const yms = [...new Set([...byKey.values()].map((b) => b.year_month))];
    const storeIds = [...new Set([...byKey.values()].map((b) => b.store_id))];
    const salesByKey = new Map<string, number>();
    if (yms.length && storeIds.length) {
      const minYm = yms.sort()[0], maxYm = yms.sort()[yms.length - 1];
      const dashRows = await fetchAll((f, t) => sb.from("kd_dashboard_daily_summary")
        .select("store_id,period_date,net_sales")
        .in("store_id", storeIds).gte("period_date", `${minYm}-01`).lt("period_date", addDays(`${maxYm}-01`, 32))
        .order("period_date").order("store_id").range(f, t));
      dashRows.forEach((r: any) => {
        const key = `${r.store_id}|${String(r.period_date).slice(0, 7)}`;
        salesByKey.set(key, (salesByKey.get(key) ?? 0) + (Number(r.net_sales) || 0));
      });
    }

    const upserts = [...byKey.values()].map((b) => {
      const salesTotal = salesByKey.get(`${b.store_id}|${b.year_month}`) ?? null;
      return {
        store_id: b.store_id, corporation_id: corpByStoreId.get(b.store_id, b.year_month) ?? null, year_month: b.year_month,
        deposit_total: b.total, deposit_count: b.count, sales_total: salesTotal,
        diff: salesTotal != null ? b.total - salesTotal : null,
        source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(),
        source_count: b.count, sync_run_id: runId,
      };
    });
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_deposit_monthly_summary").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,year_month" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    const dayUpserts = [...dayMap.values()].map((d) => ({
      store_id: d.store_id, corporation_id: corpByStoreId.get(d.store_id, d.deposit_date) ?? null, deposit_date: d.deposit_date,
      amount: d.amount, deposit_count: d.count, entries: d.entries,
      source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(), source_count: d.count, sync_run_id: runId,
    }));
    for (let i = 0; i < dayUpserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_deposit_daily").upsert(dayUpserts.slice(i, i + 500), { onConflict: "store_id,deposit_date" });
      if (upErr) throw new Error("upsert失敗(日次): " + upErr.message);
    }
    // 入金DBから消えた行（重複削除・取消等）は古い数字のまま残さない（洗い替え・安全装置付き）
    const sweepM = await sweepStale(sb, "kd_deposit_monthly_summary", runId, upserts.length);
    const sweepD = await sweepStale(sb, "kd_deposit_daily", runId, dayUpserts.length);
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_deposit_monthly_summary", p_kind: "store", p_raw_name: nm }); }
      catch (_) { /* noop */ }
    }
    const note = [depSrc === "ledger" ? "元データ: 銀行台帳" : "", unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : "", sweepM.deleted || sweepD.deleted ? `古い行を洗い替え削除(月次${sweepM.deleted}/日次${sweepD.deleted})` : "", sweepM.skipped ? `月次洗い替え見送り: ${sweepM.skipped}` : "", sweepD.skipped ? `日次洗い替え見送り: ${sweepD.skipped}` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, upserts.length, note || undefined);
    return { ok: true, job: "deposit_monthly", source: depSrc, rows: upserts.length, daily_rows: dayUpserts.length, unmatched: [...unmatched], swept: { monthly: sweepM, daily: sweepD }, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_deposit_monthly_summary");
    return { ok: false, error: String(e) };
  }
}

// ============== op=ad_monthly: kd_ad_monthly（F2 #3・2026-10-05） ==============
// 3つの元データを店舗×媒体×月に合成する（app.jsのingestAd/ingestAdFx/ingestAdExcludeと同じ解釈）:
//  ①広告費DB=stg_ad_cost（BQミラー。GAS bqGetAdCost・BQ_LOAD_TOKEN認証・ログイン不要）
//  ②広告効果シート（アクセス/ネット予約/電話/総売上/集客手数料。GAS action:data の keys 指定で当該シートだけ取得）
//  ③広告除外設定シート（店舗×月。PLの「媒体販促費(自動)」をゼロ扱いにする月）
// ②③の取得（action:data）が失敗しても①は更新する（失敗した側の列は更新せず前回値を残す・洗い替えも見送る）。
// 注意: app.jsの広告費DBは「確認」列が使われている時だけ確認済み行に絞る仕様。stg_ad_costのミラーが同じ絞り込みを
// しているかは未検証＝担当Aの新旧突合で差異があれば報告されたい。
const colOf = (H: string[], kw: string) => H.findIndex((h) => String(h).indexOf(kw) >= 0);
const colAny = (H: string[], kws: string[]) => { for (const kw of kws) { const i = colOf(H, kw); if (i >= 0) return i; } return -1; };

async function bqGetAdCostRows(): Promise<any[][]> {
  const tk = Deno.env.get("BQ_LOAD_TOKEN");
  if (!tk) throw new Error("BQ_LOAD_TOKENが未設定です（Supabaseのシークレット）");
  const url = new URL(DASH_API_URL);
  url.searchParams.set("action", "bqGetAdCost"); url.searchParams.set("token", tk);
  let lastText = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url.toString());
    lastText = await res.text();
    let j: any = null;
    try { j = JSON.parse(lastText); } catch (_) { /* GASの一時不調(HTML)→再試行 */ }
    if (j) {
      if (!j.ok) throw new Error("bqGetAdCost取得に失敗: " + (j.error ?? ""));
      return (j.sheets?.["広告費"] ?? Object.values(j.sheets ?? {})[0] ?? []) as any[][];
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1500));
  }
  throw new Error("bqGetAdCostの応答を読めませんでした: " + lastText.slice(0, 120));
}

// 2026-12-13（スプレッドシート脱却・広告 段階2）: 元データを Supabase の ad_costs / ad_effects / ad_exclusions にした。
// 切替スイッチ app_secrets.ad_source = 'db' のとき、シート(BQミラー・GAS)を使わずこの3表から kd_ad_monthly を作る。未設定・その他は従来どおり（シート）。
async function refreshAdMonthlyFromDb(sb: any) {
  const runId = await startRun(sb, "kd_ad_monthly");
  try {
    const { corpByStoreId } = await loadStoreMaps(sb);
    const aliasCache = new Map<string, string>();
    type Fx = { access: number; net_groups: number; net_people: number; tel: number; tGrp: number; tPpl: number; tSales: number; fee: number };
    type B = { store_id: string; ym: string; media: string; brand: string; cost: number | null; plan: Record<string, number>; fx: Fx | null; n: number };
    const byKey = new Map<string, B>();
    const getB = (storeId: string, ym: string, media: string, brand = ""): B => {
      const key = `${storeId}|${ym}|${media}|${brand}`;
      let b = byKey.get(key);
      if (!b) { b = { store_id: storeId, ym, media, brand, cost: null, plan: {}, fx: null, n: 0 }; byKey.set(key, b); }
      return b;
    };
    const costs = await fetchAll((f, t) => sb.from("ad_costs").select("store_id,brand_name,year_month,media_name,plan_name,amount").order("year_month").order("store_id").order("media_name").order("plan_name").range(f, t));
    for (const r of (costs ?? []) as any[]) {
      const media = await resolveMediaName(sb, aliasCache, String(r.media_name ?? "").trim() || "（媒体未指定）");
      const b = getB(r.store_id, r.year_month, media, r.brand_name ?? "");
      const amt = Number(r.amount) || 0;
      b.cost = (b.cost ?? 0) + amt; b.n++;
      const plan = String(r.plan_name ?? "").trim();
      if (plan) b.plan[plan] = (b.plan[plan] ?? 0) + amt;
    }
    const fxs = await fetchAll((f, t) => sb.from("ad_effects").select("*").order("year_month").order("store_id").order("media_name").range(f, t));
    for (const r of (fxs ?? []) as any[]) {
      const media = await resolveMediaName(sb, aliasCache, String(r.media_name ?? "").trim() || "（媒体未指定）");
      const b = getB(r.store_id, r.year_month, media, r.brand_name ?? "");
      const cur = b.fx ?? { access: 0, net_groups: 0, net_people: 0, tel: 0, tGrp: 0, tPpl: 0, tSales: 0, fee: 0 };
      cur.access += Number(r.access_count) || 0; cur.net_groups += Number(r.net_groups) || 0; cur.net_people += Number(r.net_people) || 0; cur.tel += Number(r.tel_count) || 0;
      cur.tGrp += Number(r.total_groups) || 0; cur.tPpl += Number(r.total_people) || 0; cur.tSales += Number(r.total_sales) || 0; cur.fee += Number(r.acquisition_fee) || 0;
      b.fx = cur;
    }
    const excluded = new Set<string>();
    const exs = await fetchAll((f, t) => sb.from("ad_exclusions").select("store_id,year_month").order("year_month").order("store_id").range(f, t));
    for (const r of (exs ?? []) as any[]) excluded.add(`${r.store_id}|${r.year_month}`);
    for (const key of excluded) {
      const [storeId, ym] = key.split("|");
      if (![...byKey.values()].some((b) => b.store_id === storeId && b.ym === ym)) getB(storeId, ym, "（広告除外設定のみ）");
    }
    const upserts = [...byKey.values()].map((b) => ({
      store_id: b.store_id, corporation_id: corpByStoreId.get(b.store_id, b.ym) ?? null, year_month: b.ym, media_name: b.media, brand_name: b.brand,
      ad_cost: b.cost, plan_breakdown: b.plan,
      access_count: b.fx?.access ?? null, net_groups: b.fx?.net_groups ?? null, net_people: b.fx?.net_people ?? null, tel_count: b.fx?.tel ?? null,
      total_groups: b.fx?.tGrp ?? null, total_people: b.fx?.tPpl ?? null, total_sales: b.fx?.tSales ?? null, acquisition_fee: b.fx?.fee ?? null,
      pl_excluded: excluded.has(`${b.store_id}|${b.ym}`),
      source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(), source_count: b.n, sync_run_id: runId,
    }));
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_ad_monthly").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,year_month,media_name,brand_name" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    const sweep = await sweepStale(sb, "kd_ad_monthly", runId, upserts.length);
    await finishRun(sb, runId, true, upserts.length, sweep.deleted ? `古い行${sweep.deleted}件を洗い替え削除` : undefined);
    return { ok: true, job: "ad_monthly", source: "db", rows: upserts.length, excluded_months: excluded.size, swept: sweep, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_ad_monthly");
    return { ok: false, error: String(e) };
  }
}

async function refreshAdMonthly(sb: any) {
  try {
    const { data: sw } = await sb.from("app_secrets").select("value").eq("key", "ad_source").maybeSingle();
    if (String(sw?.value ?? "").trim() === "db") return await refreshAdMonthlyFromDb(sb);
  } catch (_) { /* スイッチを読めなければ従来どおり（シート）で続行 */ }
  return await refreshAdMonthlyFromSheet(sb);
}

async function refreshAdMonthlyFromSheet(sb: any) {
  const runId = await startRun(sb, "kd_ad_monthly");
  try {
    const maps = await loadStoreMaps(sb);
    const { corpByStoreId } = maps;
    // 広告DBだけの店名→(店舗,看板)の上書き（app_secrets.kd_ad_name_overrides のJSON。キーは広告DBの生の店名＝全角括弧の旧名のみ。通常表記は標準の解決）。
    // 新横浜はユーザーの店舗対応表(DB_店舗対応)が「逆向き」＝GAS広告DBの『鶏武者（新横浜）』が看板『匠味 新横浜』、『匠味（新横浜）』が親そのもの。
    // 他の取込(予約等)のstore_aliasesには影響させない。画面(旧GAS経路)の解決結果に合わせる（2026-10-07 担当A確認）。
    let adOverrides: Record<string, { store: string; brand: string }> = {};
    try {
      const { data: ov } = await sb.from("app_secrets").select("value").eq("key", "kd_ad_name_overrides").maybeSingle();
      if (ov?.value) adOverrides = JSON.parse(ov.value);
    } catch (_) { /* 設定が壊れていても通常の解決で続行 */ }
    const adLookup = (name: string): { store_id: string; brand: string } | null => {
      const o = adOverrides[String(name ?? "").trim()];   // 生の表記で完全一致のみ（全角括弧の旧名だけ。通常表記は標準の解決）
      if (o) { const h = lookupStore(maps, o.store); return h ? { store_id: h.store_id, brand: o.brand } : null; }
      return lookupStore(maps, name);
    };
    const unmatched = new Set<string>();
    const aliasCache = new Map<string, string>();
    type Fx = { access: number; net_groups: number; net_people: number; tel: number; tGrp: number; tPpl: number; tSales: number; fee: number };
    type B = { store_id: string; ym: string; media: string; brand: string; cost: number | null; plan: Record<string, number>; fx: Fx | null; n: number };
    const byKey = new Map<string, B>();
    const getB = (storeId: string, ym: string, media: string, brand = ""): B => {
      const key = `${storeId}|${ym}|${media}|${brand}`;
      let b = byKey.get(key);
      if (!b) { b = { store_id: storeId, ym, media, brand, cost: null, plan: {}, fx: null, n: 0 }; byKey.set(key, b); }
      return b;
    };

    // ① 広告費
    const adRows = await bqGetAdCostRows();
    let noStore = 0;
    for (let r = 1; r < adRows.length; r++) {
      const row = adRows[r];
      const ym = ymOf(row[0]); const storeName = String(row[1] ?? "").trim();
      if (!ym) continue;
      if (!storeName) { noStore++; continue; }            // 店舗未指定(全体)の広告費は店舗キーを持てないため対象外(件数のみ報告)
      const hit = adLookup(storeName);
      if (!hit) { unmatched.add(storeName); continue; }
      const media = await resolveMediaName(sb, aliasCache, String(row[2] ?? "").trim() || "（媒体未指定）");
      const b = getB(hit.store_id, ym, media, hit.brand);
      const amt = num(row[4]);
      b.cost = (b.cost ?? 0) + amt; b.n++;
      const plan = String(row[3] ?? "").trim();
      if (plan) b.plan[plan] = (b.plan[plan] ?? 0) + amt;
    }

    // ② 広告効果 ③ 広告除外設定（action:data でこの2シートだけ）
    let fxOk = false, exclOk = false; const excluded = new Set<string>();
    let fxErr = "";
    try {
      const res = await dashAuthed(sb, "data", { keys: "広告効果,広告除外設定" });
      if (!res.ok) throw new Error(res.error ?? "data取得失敗");
      const fxSheet: any[][] | undefined = res.sheets?.["広告効果"];
      const exSheet: any[][] | undefined = res.sheets?.["広告除外設定"];
      if (fxSheet && fxSheet.length) {
        let hi = -1;
        for (let i = 0; i < Math.min(fxSheet.length, 12); i++) {
          const line = fxSheet[i].map((x: unknown) => String(x ?? "")).join(",");
          if (/アクセス/.test(line) && /予約|組数/.test(line)) { hi = i; break; }
        }
        if (hi < 0) hi = 0;
        const H = fxSheet[hi].map((h: unknown) => String(h).trim());
        const iD = colAny(H, ["年月", "日付"]), iS = colOf(H, "店舗"), iM = colOf(H, "媒体"), iA = colOf(H, "アクセス");
        const iG = colAny(H, ["ネット予約組数", "予約組数", "NET件数", "NET組数", "ネット予約件数", "予約件数", "組数"]);
        let iP = colAny(H, ["ネット予約人数", "予約人数", "NET人数"]); if (iP < 0) { const x = colOf(H, "人数"); if (x >= 0 && x !== iG) iP = x; }
        const iT = colAny(H, ["電話数", "電話"]), iTG = colAny(H, ["総組数"]), iTP = colAny(H, ["総人数"]), iTS = colAny(H, ["総売上"]), iFee = colAny(H, ["集客手数料"]);
        if (iD >= 0 && (iA >= 0 || iG >= 0)) {
          for (let i = hi + 1; i < fxSheet.length; i++) {
            const c = fxSheet[i];
            const ym = ymOf(c[iD]); if (!ym) continue;
            const g = (ix: number) => ix >= 0 ? num(c[ix]) : 0;
            const fx: Fx = { access: g(iA), net_groups: g(iG), net_people: g(iP), tel: g(iT), tGrp: g(iTG), tPpl: g(iTP), tSales: g(iTS), fee: g(iFee) };
            if (!Object.values(fx).some((v) => v)) continue;
            const storeName = String(iS >= 0 ? c[iS] ?? "" : "").trim();
            if (!storeName) continue;
            const hit = adLookup(storeName);
            if (!hit) { unmatched.add(storeName); continue; }
            const media = await resolveMediaName(sb, aliasCache, String(iM >= 0 ? c[iM] ?? "" : "").trim() || "（媒体未指定）");
            const b = getB(hit.store_id, ym, media, hit.brand);
            const cur = b.fx ?? { access: 0, net_groups: 0, net_people: 0, tel: 0, tGrp: 0, tPpl: 0, tSales: 0, fee: 0 };
            (Object.keys(cur) as (keyof Fx)[]).forEach((k) => { cur[k] += fx[k]; });
            b.fx = cur;
          }
          fxOk = true;
        } else fxErr = "広告効果シートの列を読めません";
      } else fxOk = true; // シートが空/未配信＝広告効果なし（前回値は消す）
      if (exSheet) {
        for (let i = 1; i < exSheet.length; i++) {
          const c = exSheet[i]; const storeName = String(c[1] ?? "").trim(); const ym = ymOf(c[0]);
          if (!storeName || !ym) continue;
          const hit = adLookup(storeName);
          if (!hit) { unmatched.add(storeName); continue; }
          excluded.add(`${hit.store_id}|${ym}`);
        }
      }
      exclOk = true;
    } catch (e) { fxErr = fxErr || String(e).slice(0, 120); }

    // 除外設定だけがある店舗×月にも行を作る（PL側がフラグを引けるように。媒体は便宜上の固定名）
    if (exclOk) for (const key of excluded) {
      const [storeId, ym] = key.split("|");
      if (![...byKey.values()].some((b) => b.store_id === storeId && b.ym === ym)) getB(storeId, ym, "（広告除外設定のみ）");
    }

    const upserts = [...byKey.values()].map((b) => {
      const row: Record<string, unknown> = {
        store_id: b.store_id, corporation_id: corpByStoreId.get(b.store_id, b.ym) ?? null, year_month: b.ym, media_name: b.media, brand_name: b.brand,
        ad_cost: b.cost, plan_breakdown: b.plan,
        source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(), source_count: b.n, sync_run_id: runId,
      };
      if (fxOk) Object.assign(row, {
        access_count: b.fx?.access ?? null, net_groups: b.fx?.net_groups ?? null, net_people: b.fx?.net_people ?? null, tel_count: b.fx?.tel ?? null,
        total_groups: b.fx?.tGrp ?? null, total_people: b.fx?.tPpl ?? null, total_sales: b.fx?.tSales ?? null, acquisition_fee: b.fx?.fee ?? null,
      });
      if (exclOk) row.pl_excluded = excluded.has(`${b.store_id}|${b.ym}`);
      return row;
    });
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_ad_monthly").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,year_month,media_name,brand_name" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    // 洗い替え: ①②③が全て取れた時だけ（一部失敗時は消さない）
    const sweep = (fxOk && exclOk) ? await sweepStale(sb, "kd_ad_monthly", runId, upserts.length) : { deleted: 0, skipped: "広告効果/除外設定の取得に失敗したため見送り" };
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_ad_monthly", p_kind: "store", p_raw_name: nm }); } catch (_) { /* noop */ }
    }
    const note = [unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : "", noStore ? `店舗未指定の広告費${noStore}行は対象外` : "",
      sweep.deleted ? `古い行${sweep.deleted}件を洗い替え削除` : "", !(fxOk && exclOk) ? `広告効果/除外設定は前回値のまま(${fxErr})` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, upserts.length, note || undefined);
    return { ok: true, job: "ad_monthly", rows: upserts.length, fx_ok: fxOk, excl_ok: exclOk, excluded_months: excluded.size, no_store_rows: noStore, unmatched: [...unmatched], swept: sweep, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_ad_monthly");
    return { ok: false, error: String(e) };
  }
}

// ============== op=delivery_daily: kd_delivery_daily（明細分析の「デリバリー」区分・2026-10-06） ==============
// 元データ: GAS bqGetDelivery（stg_delivery_order=ロケットナウ等の店舗×日の件数・純売上。login経由）＋ Supabase delivery_orders（Uber Eats・2026-12-20〜）。
// 商品は文字列(items_text)のためランキング/ABCの対象外。months窓内だけ洗い替え（既定3か月。バックフィルは months:40 等）。
async function sweepWindow(sb: any, table: string, dateCol: string, runId: string, from: string, to: string, newCount: number) {
  const win = (q: any) => q.gte(dateCol, from).lte(dateCol, to).or(`sync_run_id.is.null,sync_run_id.neq.${runId}`);
  const { count: stale, error: cErr } = await win(sb.from(table).select("id", { count: "exact", head: true }));
  if (cErr) return { deleted: 0, skipped: "count失敗: " + cErr.message };
  if (!stale) return { deleted: 0 };
  if (newCount < 5 || stale > newCount * 0.5) return { deleted: 0, skipped: `窓内の古い行${stale}件が今回${newCount}件の半分超のため削除せず（部分応答の疑い）` };
  const { error: dErr } = await win(sb.from(table).delete());
  if (dErr) return { deleted: 0, skipped: "delete失敗: " + dErr.message };
  return { deleted: stale };
}
async function refreshDeliveryDaily(sb: any, body: any) {
  const months = Math.max(1, Math.min(60, Number(body.months) || 3));
  const runId = await startRun(sb, "kd_delivery_daily");
  try {
    const maps = await loadStoreMaps(sb);
    const res = await dashAuthed(sb, "bqGetDelivery", { months });
    if (!res.ok) throw new Error("bqGetDelivery取得に失敗: " + (res.error ?? ""));
    const rows: any[][] = res.sheets?.delivery ?? [];
    const unmatched = new Set<string>();
    const byKey = new Map<string, { store_id: string; biz_date: string; channel: string; orders: number; net_sales: number }>();
    let minDate = "9999-12-31", maxDate = "0000-01-01";
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const hit = lookupStore(maps, String(row[0] ?? "").trim());
      const date = toDateStr(row[1]);
      if (!date) continue;
      if (!hit) { unmatched.add(String(row[0] ?? "")); continue; }
      const channel = String(row[2] ?? "").trim() || "デリバリー";
      const key = `${hit.store_id}|${date}|${channel}`;
      const b = byKey.get(key) ?? { store_id: hit.store_id, biz_date: date, channel, orders: 0, net_sales: 0 };
      b.orders += num(row[3]); b.net_sales += num(row[5]);
      byKey.set(key, b);
      if (date < minDate) minDate = date; if (date > maxDate) maxDate = date;
    }
    // 2026-12-20: Uber Eats はスプレッドシート付きGASを通さず、Supabase の delivery_orders（ns-daily-import が直接入れる）から日別に集計して足す。
    //   窓（months）の下限より前の日付は GAS 側と同じく対象外にして、洗い替えの窓が不用意に広がらないようにする。
    const cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months); const cutoffStr = cutoff.toISOString().slice(0, 10);
    const ueRows = await fetchAll((f, t) => sb.from("delivery_orders").select("store_id,txn_date,sales,order_no,txn_type").eq("channel", "ubereats").gte("txn_date", cutoffStr).order("txn_date").order("order_no").range(f, t));
    const ueOrders = new Map<string, Set<string>>();
    for (const r of ueRows as any[]) {
      const date = String(r.txn_date).slice(0, 10);
      const key = `${r.store_id}|${date}|Uber Eats`;
      const b = byKey.get(key) ?? { store_id: r.store_id, biz_date: date, channel: "Uber Eats", orders: 0, net_sales: 0 };
      b.net_sales += num(r.sales);
      // 件数は売上の注文だけ（払い戻し行は件数に数えない）
      if (r.txn_type === "PAY") { const set = ueOrders.get(key) ?? new Set<string>(); set.add(String(r.order_no)); ueOrders.set(key, set); b.orders = set.size; }
      byKey.set(key, b);
      if (date < minDate) minDate = date; if (date > maxDate) maxDate = date;
    }
    const upserts = [...byKey.values()].map((b) => ({ ...b, computed_at: new Date().toISOString(), sync_run_id: runId }));
    for (let i = 0; i < upserts.length; i += 500) {
      const { error } = await sb.from("kd_delivery_daily").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,biz_date,channel" });
      if (error) throw new Error("upsert失敗: " + error.message);
    }
    // 窓の下限は months 前の月初に丸めず、実際に返ってきた最小日付から（GAS側のcutoffは日付単位）
    const sweep = upserts.length ? await sweepWindow(sb, "kd_delivery_daily", "biz_date", runId, minDate, maxDate, upserts.length) : { deleted: 0 };
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_delivery_daily", p_kind: "store", p_raw_name: nm }); } catch (_) { /* noop */ }
    }
    const note = [unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : "", sweep.deleted ? `窓内の古い行${sweep.deleted}件を洗い替え削除` : "", (sweep as any).skipped ? `洗い替え見送り: ${(sweep as any).skipped}` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, upserts.length, note || undefined);
    return { ok: true, job: "delivery_daily", rows: upserts.length, range: [minDate, maxDate], unmatched: [...unmatched], swept: sweep, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_delivery_daily");
    return { ok: false, error: String(e) };
  }
}

// ============== op=detail_daily: kd_detail_item_daily / kd_detail_hour_daily（明細分析・2026-10-06） ==============
// 元データ: GAS bqDetailItemDailyForSync（担当A実装・BQ_LOAD_TOKEN認証・ログイン不要・1回最大31日）。ランチ/ディナーの
// 境目やドリンク/フード/カラオケの判定はGAS(bqDetailと同一ロジック)で適用済みの結果をそのまま保存する（計算式は1か所）。
// 呼び方: { op:'detail_daily', from?, to? }（既定=前月1日〜今日。31日ごとに順に取得）。窓ごとに洗い替え（安全装置付き）。
// 有効化フラグ: app_secrets.kd_detail_daily_enabled='1' になるまで、取込完了ドリブン(op=due)には載せない
//   （GASアクションの本番貼替・突合確認前に毎時の失敗通知を出さないため）。手動実行(op直指定)はいつでも可。
async function bqDetailItemDailyRows(from: string, to: string): Promise<{ logic_ver: number | null; item: any[][]; hour: any[][] }> {
  const tk = Deno.env.get("BQ_LOAD_TOKEN");
  if (!tk) throw new Error("BQ_LOAD_TOKENが未設定です（Supabaseのシークレット）");
  const url = new URL(DASH_API_URL);
  url.searchParams.set("action", "bqDetailItemDailyForSync"); url.searchParams.set("token", tk);
  url.searchParams.set("from", from); url.searchParams.set("to", to); url.searchParams.set("part", "both");
  let lastText = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url.toString());
    lastText = await res.text();
    let j: any = null;
    try { j = JSON.parse(lastText); } catch (_) { /* GASの一時不調(HTML)→再試行 */ }
    if (j) {
      if (!j.ok) {
        // 同じBQ_LOAD_TOKENで他のtoken認証アクション(bqGetAdCost等)は通るのに本アクションだけunauthorizedなら、
        // 未知のアクションがセッション必須の経路に落ちている＝本番Webアプリのデプロイが古い（新バージョン未作成）可能性が高い
        const hint = j.error === "unauthorized" ? "（同じトークンで他のtoken認証アクションは通るため、GAS本番Webアプリに本アクションが載っていない＝『デプロイを管理→新バージョン』が未実施の可能性）" : "";
        throw new Error("bqDetailItemDailyForSync失敗: " + (j.error ?? JSON.stringify(j).slice(0, 120)) + hint);
      }
      return { logic_ver: j.logic_ver ?? null, item: j.sheets?.item ?? [], hour: j.sheets?.hour ?? [] };
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  throw new Error("bqDetailItemDailyForSyncの応答を読めませんでした: " + lastText.slice(0, 120));
}
async function refreshDetailDaily(sb: any, body: any) {
  const today = jstToday();
  const prevMonthFirst = (() => { const [y, m] = today.split("-").map(Number); return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10); })();
  const from: string = typeof body.from === "string" ? body.from : prevMonthFirst;
  const to: string = typeof body.to === "string" ? body.to : today;
  const runId = await startRun(sb, "kd_detail_item_daily", from, to);
  try {
    const maps = await loadStoreMaps(sb);
    const unmatched = new Set<string>();
    let itemTotal = 0, hourTotal = 0, deleted = 0; const skips: string[] = []; let logicVer: number | null = null;
    // 31日ごとの窓
    for (let cur = from; cur <= to;) {
      const winEnd = (() => { const e = addDays(cur, 30); return e < to ? e : to; })();
      const g = await bqDetailItemDailyRows(cur, winEnd);
      logicVer = g.logic_ver;
      const itemMap = new Map<string, any>(); const hourMap = new Map<string, any>();
      for (let r = 1; r < g.item.length; r++) {
        const row = g.item[r];
        const hit = lookupStore(maps, String(row[0] ?? "").trim()); const date = toDateStr(row[1]); const dp = String(row[2] ?? "").trim();
        if (!date || (dp !== "lunch" && dp !== "dinner")) continue;
        if (!hit) { unmatched.add(String(row[0] ?? "")); continue; }
        const item = String(row[3] ?? "").trim() || "(不明)";
        const key = `${hit.store_id}|${date}|${dp}|${item}`;
        const b = itemMap.get(key) ?? { store_id: hit.store_id, biz_date: date, daypart: dp, item_name: item, category: String(row[4] ?? "").trim() || null, qty: 0, sales_incl: 0, sales_excl: 0 };
        b.qty += num(row[5]); b.sales_incl += num(row[6]); b.sales_excl += num(row[7]);
        itemMap.set(key, b);
      }
      for (let r = 1; r < g.hour.length; r++) {
        const row = g.hour[r];
        const hit = lookupStore(maps, String(row[0] ?? "").trim()); const date = toDateStr(row[1]); const dp = String(row[2] ?? "").trim();
        const hr = Number(row[3]);
        if (!date || (dp !== "lunch" && dp !== "dinner") || !Number.isFinite(hr)) continue;
        if (!hit) { unmatched.add(String(row[0] ?? "")); continue; }
        const key = `${hit.store_id}|${date}|${dp}|${hr}`;
        const b = hourMap.get(key) ?? { store_id: hit.store_id, biz_date: date, daypart: dp, hour: hr, sales_incl: 0, sales_excl: 0, checks: 0, guests_otoshi: 0, qty: 0, drink_excl: 0, food_excl: 0, karaoke_excl: 0 };
        b.sales_incl += num(row[4]); b.sales_excl += num(row[5]); b.checks += num(row[6]); b.guests_otoshi += num(row[7]); b.qty += num(row[8]);
        b.drink_excl += num(row[9]); b.food_excl += num(row[10]); b.karaoke_excl += num(row[11]);
        hourMap.set(key, b);
      }
      const stamp = { logic_ver: logicVer, computed_at: new Date().toISOString(), sync_run_id: runId };
      const itemRows = [...itemMap.values()].map((b) => ({ ...b, ...stamp }));
      const hourRows = [...hourMap.values()].map((b) => ({ ...b, ...stamp }));
      for (let i = 0; i < itemRows.length; i += 1000) {
        const { error } = await sb.from("kd_detail_item_daily").upsert(itemRows.slice(i, i + 1000), { onConflict: "store_id,biz_date,daypart,item_name" });
        if (error) throw new Error("item upsert失敗: " + error.message);
      }
      for (let i = 0; i < hourRows.length; i += 1000) {
        const { error } = await sb.from("kd_detail_hour_daily").upsert(hourRows.slice(i, i + 1000), { onConflict: "store_id,biz_date,daypart,hour" });
        if (error) throw new Error("hour upsert失敗: " + error.message);
      }
      itemTotal += itemRows.length; hourTotal += hourRows.length;
      // 窓内の洗い替え（BQ側で消えた/変わった行を残さない。空応答や部分応答では消さない安全装置付き）
      const s1 = await sweepWindow(sb, "kd_detail_item_daily", "biz_date", runId, cur, winEnd, itemRows.length);
      const s2 = await sweepWindow(sb, "kd_detail_hour_daily", "biz_date", runId, cur, winEnd, hourRows.length);
      deleted += s1.deleted + s2.deleted;
      if ((s1 as any).skipped) skips.push(`${cur}〜 item: ${(s1 as any).skipped}`);
      if ((s2 as any).skipped) skips.push(`${cur}〜 hour: ${(s2 as any).skipped}`);
      cur = addDays(winEnd, 1);
    }
    for (const nm of unmatched) {
      try { await sb.rpc("kd_report_unresolved_name", { p_source_table: "kd_detail_item_daily", p_kind: "store", p_raw_name: nm }); } catch (_) { /* noop */ }
    }
    const note = [unmatched.size ? `店舗名未対応: ${[...unmatched].join("、")}` : "", deleted ? `古い行${deleted}件を洗い替え削除` : "", skips.length ? `洗い替え見送り: ${skips.join(" / ")}` : "", logicVer != null ? `logic_ver=${logicVer}` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, itemTotal + hourTotal, note || undefined);
    return { ok: true, job: "detail_daily", from, to, item_rows: itemTotal, hour_rows: hourTotal, logic_ver: logicVer, deleted, skips, unmatched: [...unmatched], sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_detail_item_daily");
    return { ok: false, error: String(e) };
  }
}

// ============== op=home_kpi: kd_home_kpi_snapshot ==============
async function refreshHomeKpi(sb: any) {
  const today = jstToday();
  const runId = await startRun(sb, "kd_home_kpi_snapshot", today.slice(0, 7) + "-01", today);
  try {
    const { data: storeRows } = await sb.from("stores").select("id,corporation_id");
    const stores = (storeRows ?? []) as { id: string; corporation_id: string | null }[];

    // 2026-10-03変更（ユーザー回答「売上は前日分が分かればよい」）: 売上の取込は朝に前日分までが入る運用で、
    // 当日(JST)の行は一日中0/nullになる。そこで「売上のある最新営業日」(=dataDate・通常は前日)を基準に、
    // その日の実績・その月の月初〜dataDateの累計・同期間の目標累計を出す（達成率の分子分母の期間を揃える）。
    // 行のキー(period_date)は従来どおり今日のまま＝keiei-api-home等の読み手は無変更で動く。
    const { data: latest } = await sb.from("kd_dashboard_daily_summary").select("period_date")
      .lte("period_date", today).gt("net_sales", 0).order("period_date", { ascending: false }).limit(1);
    const dataDate: string = latest?.[0]?.period_date ?? today;
    const monthStart = dataDate.slice(0, 7) + "-01";

    // 最新営業日の実績
    const { data: todayRows } = await sb.from("kd_dashboard_daily_summary")
      .select("store_id,net_sales,guests,parties").eq("period_date", dataDate);
    const todayMap = new Map<string, any>();
    (todayRows ?? []).forEach((r: any) => todayMap.set(r.store_id, r));

    // 月累計売上（月初〜dataDate）
    const { data: mtdRows } = await sb.from("kd_dashboard_daily_summary")
      .select("store_id,net_sales").gte("period_date", monthStart).lte("period_date", dataDate);
    const mtdMap = new Map<string, number>();
    (mtdRows ?? []).forEach((r: any) => mtdMap.set(r.store_id, (mtdMap.get(r.store_id) ?? 0) + (Number(r.net_sales) || 0)));

    // 月初〜dataDateぶんの日別売上目標を積み上げ（dash_sales_target_daily。dash-syncが既に日次で維持）
    const { data: targetRows } = await sb.from("dash_sales_target_daily")
      .select("store_id,sales_target").gte("biz_date", monthStart).lte("biz_date", dataDate);
    const targetMap = new Map<string, number>();
    (targetRows ?? []).forEach((r: any) => targetMap.set(r.store_id, (targetMap.get(r.store_id) ?? 0) + (Number(r.sales_target) || 0)));

    // 本部タスク滞留数（法人単位。hq_tasks.corp ⇔ corporations.name の名称一致でひも付け）
    const { data: corpRows } = await sb.from("corporations").select("id,name");
    const corpIdByName = new Map<string, string>();
    (corpRows ?? []).forEach((c: any) => corpIdByName.set(c.name, c.id));
    const { data: overdueTasks } = await sb.from("hq_tasks").select("corp")
      .neq("status", "done").lt("due_date", today).is("deleted_at", null);
    const overdueByCorpId = new Map<string, number>();
    (overdueTasks ?? []).forEach((t: any) => {
      const cid = corpIdByName.get(t.corp);
      if (!cid) return; // 名称不一致は静かにスキップ（4法人のみで既知の値のため。将来kd_unresolved_names化を検討）
      overdueByCorpId.set(cid, (overdueByCorpId.get(cid) ?? 0) + 1);
    });

    const upserts = stores.map((s) => ({
      store_id: s.id, corporation_id: s.corporation_id, period_date: today, data_date: dataDate,
      today_sales: todayMap.get(s.id)?.net_sales ?? null,
      today_guests: todayMap.get(s.id)?.guests ?? null,
      today_parties: todayMap.get(s.id)?.parties ?? null,
      mtd_sales: mtdMap.get(s.id) ?? 0,
      budget_achievement_rate: targetMap.get(s.id) ? (mtdMap.get(s.id) ?? 0) / (targetMap.get(s.id) as number) : null,
      daily_report_submission_rate: null, // TODO: 出典テーブル未特定（nippo日報の提出状況）。司令塔確認後に実装
      checklist_completion_rate: null,    // TODO: 出典テーブル未特定（checklist_checks等）。司令塔確認後に実装
      hq_task_overdue_count: s.corporation_id ? (overdueByCorpId.get(s.corporation_id) ?? 0) : null,
      source_updated_at: new Date().toISOString(), computed_at: new Date().toISOString(),
      source_count: 1, sync_run_id: runId,
    }));
    for (let i = 0; i < upserts.length; i += 500) {
      const { error: upErr } = await sb.from("kd_home_kpi_snapshot").upsert(upserts.slice(i, i + 500), { onConflict: "store_id,period_date" });
      if (upErr) throw new Error("upsert失敗: " + upErr.message);
    }
    await finishRun(sb, runId, true, upserts.length);
    return { ok: true, job: "home_kpi", rows: upserts.length, data_date: dataDate, sync_run_id: runId };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_home_kpi_snapshot");
    return { ok: false, error: String(e) };
  }
}

// ============== op=unresolved_notify: kd_unresolved_namesの日次Lark digest ==============
async function notifyUnresolved(sb: any) {
  const { data, error } = await sb.from("kd_unresolved_names").select("source_table,kind,raw_name,occurrences,last_seen")
    .eq("status", "open").order("occurrences", { ascending: false }).limit(20);
  if (error) return { ok: false, error: error.message };
  if (!data || !data.length) return { ok: true, count: 0, sent: { skipped: true } };
  const lines = [`🏷️ 未解決の店舗名/媒体名（${data.length}件・上位20件）`];
  data.forEach((r: any, i: number) => lines.push(`${i + 1}. [${r.kind}] "${r.raw_name}"（${r.source_table}・${r.occurrences}回・最終${String(r.last_seen).slice(0, 10)}）`));
  lines.push("→ store_aliases/media_aliasに正式名を登録すると次回から自動で解消します");
  const sent = await sendLark(sb, lines.join("\n"));
  return { ok: true, count: data.length, sent };
}

// ============== op=due: 今回どのopを実行すべきかを返す（取込完了ドリブン・2026-10-03） ==============
// ユーザー回答「売上は前日分が分かればよい（リアルタイム不要）」。売上の元データは朝の取込（zeroregi 06:3x → dinii 07:3x〜08:3x →
// morning-refresh 08:49 → bq-sales-reconcile 11:0x）で前日分が確定し、それ以外の時間帯は変わらない。毎時に重いGAS呼び出し
// （dashboard_daily 平均32秒・失敗16.5%）を回しても読むのは同じ数字なので、ns-daily-importの完了記録(import_runs)を見て、
// 「関連する取込が前回のkd_更新より新しく終わった時」だけ重い更新を走らせる。手入力（DB_PL等）の反映用に、日中は
// 前回成功から3時間たっていれば保険として走らせる。home_kpi（Supabase内3秒）は毎回走らせる。
const DUE_GROUPS: { name: string; kdJob: string; ops: string[]; imports: string[]; safetyHours: number | null; flagKey?: string }[] = [
  { name: "売上・PL", kdJob: "kd_dashboard_daily_summary", ops: ["dashboard_daily", "store_monthly", "pl_monthly", "ad_monthly", "delivery_daily"], safetyHours: 3,
    imports: ["zeroregi-akihabara", "dinii-orders", "dinii-payment-ns", "dinii-payment-nstyle", "morning-refresh", "bq-sales-reconcile", "smaregi-payroll", "infomart-siire", "rocketnow-sales"] },
  { name: "入金", kdJob: "kd_deposit_monthly_summary", ops: ["deposit_monthly"], safetyHours: null,
    imports: ["paypay-bank", "paypay-bank-b", "paypay-merchant-deposit", "paypay-merchant-deposit-nstyle", "smbc-card-deposit", "smbc-card-deposit-toho", "morning-refresh"] },
  { name: "明細", kdJob: "kd_detail_item_daily", ops: ["detail_daily"], safetyHours: null, flagKey: "kd_detail_daily_enabled",
    imports: ["dinii-orders", "morning-refresh"] },
  { name: "予約", kdJob: "kd_reservation_daily_summary", ops: ["reservation_daily"], safetyHours: null,
    imports: ["tabelog-note-reservation", "dinii-reservation", "bq-reservation-sync"] },
];
async function planDue(sb: any) {
  const due: string[] = []; const reasons: Record<string, string> = {};
  const hourJst = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
  for (const g of DUE_GROUPS) {
    if (g.flagKey) {   // 有効化フラグ(app_secrets)が'1'になるまで自動実行しない
      const { data: fl } = await sb.from("app_secrets").select("value").eq("key", g.flagKey).maybeSingle();
      if ((fl?.value ?? "").trim() !== "1") continue;
    }
    const { data: lastRun } = await sb.from("kd_sync_runs").select("started_at").eq("job", g.kdJob).eq("status", "success")
      .order("started_at", { ascending: false }).limit(1);
    const lastStart: string | null = lastRun?.[0]?.started_at ?? null;
    const { data: imp } = await sb.from("import_runs").select("job,finished_at").in("job", g.imports).in("status", ["success", "partial"])
      .not("finished_at", "is", null).order("finished_at", { ascending: false }).limit(1);
    const lastImp = imp?.[0] ?? null;
    let why = "";
    if (!lastStart) why = "初回";
    else if (lastImp && lastImp.finished_at > lastStart) why = `取込完了(${lastImp.job} ${String(lastImp.finished_at).slice(11, 16)}UTC)が前回更新より新しい`;
    else if (g.safetyHours && hourJst >= 8 && hourJst <= 22 && (Date.now() - new Date(lastStart).getTime()) / 3600000 >= g.safetyHours) why = `前回更新から${g.safetyHours}時間以上（手入力反映の保険）`;
    if (why) { due.push(...g.ops); reasons[g.name] = why; }
  }
  due.push("home_kpi");   // Supabase内で完結(平均3秒)・本部タスク滞留数などの鮮度のため毎回
  due.push("sessions_cleanup");
  due.push("events");
  due.push("reviews");  // ダイニー回答・Google口コミの鏡（GAS 1回・2026-11-06）   // DB_イベントの鏡（kd_events）。GAS 1回・数十行なので毎回（2026-11-06）
  return { ok: true, due, reasons };
}

// ============== op=events: DB_イベント（経営ダッシュボードのスプレッドシート）を kd_events に鏡写し（2026-11-06・画像日報 v2）==============
// GAS action=data keys=イベント（ID,日付,イベント名,会場,対象店舗,メモ）を全期間取得して kd_events を洗い替える。
// 会場→エリアは event_venues（ハブ側マスタ）で解決。対象店舗名は stores の名前/別名で store_id に解決（名前一致はここだけ。画像側は event_area で判定）。
function eventHash(s: string): string { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(16).padStart(8, "0").slice(0, 6); }
async function refreshEvents(sb: any) {
  const runId = await startRun(sb, "kd_events");
  const startedAt = new Date().toISOString();
  try {
    // 2026-12-13: 元データの切替（app_secrets.events_source='db' で Supabase の dash_events、無ければ従来のシート）
    const { data: swRow } = await sb.from("app_secrets").select("value").eq("key", "events_source").maybeSingle();
    let rows: any[][];
    if (swRow?.value === "db") {
      const { data: evs, error: evErr } = await sb.from("dash_events").select("id,event_date,name,venue,stores,memo").order("event_date");
      if (evErr) throw new Error("dash_events 読み込み失敗: " + evErr.message);
      rows = [["ID", "日付", "イベント名", "会場", "対象店舗", "メモ"], ...((evs ?? []) as any[]).map((e) => [e.id, e.event_date, e.name, e.venue, e.stores, e.memo])];
    } else {
      const r = await dashAuthed(sb, "data", { keys: "イベント", months: 0 });
      if (!r?.ok) throw new Error("GAS data(イベント) 失敗: " + (r?.error ?? ""));
      rows = (r.sheets?.["イベント"] ?? []) as any[][];
    }
    const H = (rows[0] ?? []).map((h: unknown) => String(h ?? "").trim());
    const col = (names: string[]) => H.findIndex((h: string) => names.includes(h));
    const iId = col(["ID", "id"]), iD = col(["日付"]), iN = col(["イベント名", "イベント"]), iV = col(["会場"]), iS = col(["対象店舗", "店舗"]), iM = col(["メモ"]);
    if (iD < 0 || iN < 0) throw new Error("DB_イベント の見出しに 日付/イベント名 がありません: " + H.join(","));
    const maps = await loadStoreMaps(sb);
    const { data: venues } = await sb.from("event_venues").select("venue_key,name,area");
    const venueByName = new Map<string, any>(((venues ?? []) as any[]).map((v) => [String(v.name).trim(), v]));
    const upserts: any[] = []; const unresolvedStores = new Set<string>(); const unknownVenues = new Set<string>();
    for (const row of rows.slice(1)) {
      const date = toDateStr(row[iD]); const name = String(row[iN] ?? "").trim();
      if (!date || !name) continue;
      const venueName = iV >= 0 ? String(row[iV] ?? "").trim() : "";
      const v = venueName ? venueByName.get(venueName) : null;
      if (venueName && !v) unknownVenues.add(venueName);
      const names = (iS >= 0 ? String(row[iS] ?? "") : "").split(/[,、]/).map((x) => x.trim()).filter(Boolean);
      const ids: string[] = [];
      for (const n of names) { const hit = lookupStore(maps, n); if (hit) ids.push(hit.store_id); else unresolvedStores.add(n); }
      const memo = iM >= 0 ? String(row[iM] ?? "").trim() : "";
      const rawId = iId >= 0 ? String(row[iId] ?? "").trim() : "";
      upserts.push({
        event_id: rawId || `ev_${date.replace(/-/g, "")}_${eventHash(name)}`,
        venue_key: v?.venue_key ?? null, venue_name: venueName || null, event_name: name, event_date: date,
        area: v?.area ?? null, source: memo === "自動取得" || rawId.startsWith("ya_") ? "auto" : "manual", confirmed: true,
        target_store_ids: [...new Set(ids)], target_store_names: names, memo: memo || null, synced_at: startedAt,
      });
    }
    for (let i = 0; i < upserts.length; i += 500) {
      const { error } = await sb.from("kd_events").upsert(upserts.slice(i, i + 500), { onConflict: "event_id" });
      if (error) throw new Error("kd_events upsert失敗: " + error.message);
    }
    // 今回の取得に無かった行（シートから消えた＝掲載終了/削除）は落とす。取得が空のときは安全のため消さない
    let deleted = 0;
    if (upserts.length > 0) {
      const { data: gone } = await sb.from("kd_events").delete().lt("synced_at", startedAt).select("event_id");
      deleted = gone?.length ?? 0;
    }
    const note = [unknownVenues.size ? `会場未登録(event_venues): ${[...unknownVenues].join("、")}` : "", unresolvedStores.size ? `店舗名未対応: ${[...unresolvedStores].join("、")}` : ""].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, upserts.length, note || undefined);
    return { ok: true, rows: upserts.length, deleted, unknown_venues: [...unknownVenues], unresolved_stores: [...unresolvedStores] };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_events");
    return { ok: false, error: String(e) };
  }
}

// ============== op=reviews: ダイニーDB（来店アンケート）と 口コミ推移ログ（Google口コミ）を kd_ に鏡写し（2026-11-06・画像日報 v3）==============
// 見出しの探し方は app.js ingestDinii / ingestReview と同じ（店舗名・来店日時・「また来たい」列／取得日・店舗名・累計・平均星・前回比）。
function colAnyR(H: string[], names: string[]): number { for (const n of names) { const i = H.findIndex((h) => h === n); if (i >= 0) return i; } for (const n of names) { const i = H.findIndex((h) => h.includes(n)); if (i >= 0) return i; } return -1; }
function parseJstTs(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${(m[4] ?? "0").padStart(2, "0")}:${m[5] ?? "00"}:${m[6] ?? "00"}+09:00`;
  const d = new Date(s); return isNaN(d.getTime()) ? null : d.toISOString();
}
async function refreshReviews(sb: any) {
  const runId = await startRun(sb, "kd_reviews");
  const startedAt = new Date().toISOString();
  try {
    const r = await dashAuthed(sb, "data", { keys: "dinii,review", months: 4 });
    if (!r?.ok) throw new Error("GAS data(dinii,review) 失敗: " + (r?.error ?? ""));
    const maps = await loadStoreMaps(sb);
    const unresolved = new Set<string>();
    // --- ダイニー来店アンケート ---
    const dr: any[][] = (r.sheets?.dinii ?? []) as any[][];
    let hi = 0; for (let i = 0; i < Math.min(dr.length, 12); i++) { const line = (dr[i] ?? []).map((x: unknown) => String(x ?? "")).join(","); if (/また来|またき/.test(line) && /店舗/.test(line)) { hi = i; break; } }
    const DH = (dr[hi] ?? []).map((h: unknown) => String(h ?? "").trim());
    const iS = colAnyR(DH, ["店舗名", "店舗"]), iV = colAnyR(DH, ["来店日時", "来店日", "来店", "日付", "営業日"]), iA = colAnyR(DH, ["回答日時", "回答日", "タイムスタンプ"]), iL = colAnyR(DH, ["LINE ID", "LINEID", "LINE"]);
    let iQ = DH.findIndex((h: string) => /また来|またき/.test(h)); if (iQ < 0 && DH.length > 6) iQ = 6;
    const dinii: any[] = []; let diniiSkipped = 0;
    if (iS >= 0 && iQ >= 0) for (const row of dr.slice(hi + 1)) {
      const st = String(row[iS] ?? "").trim(); if (!st) continue;
      const raw = String(row[iQ] ?? "").trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
      if (raw === "" || !/[0-9]/.test(raw)) { diniiSkipped++; continue; }   // 0点は有効・空欄と未回答テキストだけ除外（app.js と同じ）
      const hit = lookupStore(maps, st); if (!hit) { unresolved.add(st); continue; }
      const visited = iV >= 0 ? parseJstTs(row[iV]) : null, answered = iA >= 0 ? parseJstTs(row[iA]) : null;
      const key = `${st}|${iV >= 0 ? String(row[iV] ?? "") : ""}|${iL >= 0 ? String(row[iL] ?? "") : ""}`;
      dinii.push({ response_key: "dn_" + eventHash(key) + eventHash(key.split("").reverse().join("")), store_id: hit.store_id, store_name_raw: st, visited_at: visited, answered_at: answered, score: Number(raw.match(/-?\d+(?:\.\d+)?/)?.[0] ?? NaN), synced_at: startedAt });
    }
    const dmap = new Map(dinii.filter((x) => !isNaN(x.score)).map((x) => [x.response_key, x]));
    const dlist = [...dmap.values()];
    for (let i = 0; i < dlist.length; i += 500) { const { error } = await sb.from("kd_dinii_responses").upsert(dlist.slice(i, i + 500), { onConflict: "response_key" }); if (error) throw new Error("kd_dinii_responses upsert失敗: " + error.message); }
    // --- Google 口コミ スナップショット（看板＝Google掲載ごと。2026-11-06 v4）---
    // 口コミ推移ログは 1行＝1掲載（例: 黒霧屋 新横浜／カラオケ 彩-irodori 新横浜アリーナ通り店／うお蔵 新横浜）。
    // 看板ごとの行を kd_google_review_listings に、店舗合計（看板の合計・星は件数加重平均）を kd_google_review_snapshots に書く。
    // v3 までは店舗ID×取得日で 1 行に潰していて最後の看板だけが残っていた（黒霧屋＝うお蔵のみ）。
    const rr: any[][] = (r.sheets?.review ?? []) as any[][];
    let rh = 0; for (let i = 0; i < Math.min(rr.length, 6); i++) { const line = (rr[i] ?? []).map((x: unknown) => String(x ?? "")).join(","); if (/店舗/.test(line) && /平均星|星/.test(line)) { rh = i; break; } }
    const RH = (rr[rh] ?? []).map((h: unknown) => String(h ?? "").trim());
    const jD = colAnyR(RH, ["取得日", "日付"]), jS = colAnyR(RH, ["店舗名", "店舗"]), jC = colAnyR(RH, ["累計", "件数"]), jSt = colAnyR(RH, ["平均星", "星", "評価"]), jDl = colAnyR(RH, ["前回比"]), jG = colAnyR(RH, ["Google名称", "Google名"]);
    const listings = new Map<string, any>();
    if (jS >= 0 && jD >= 0) for (const row of rr.slice(rh + 1)) {
      const st = String(row[jS] ?? "").trim(); if (!st) continue;
      const d = toDateStr(row[jD]); if (!d) continue;
      const hit = lookupStore(maps, st); if (!hit) { unresolved.add(st); continue; }
      const dl = jDl >= 0 && String(row[jDl] ?? "").trim() !== "" ? Math.round(num(row[jDl])) : null;
      listings.set(`${hit.store_id}|${st}|${d}`, { store_id: hit.store_id, listing_name: st, fetched_on: d, total_count: jC >= 0 ? Math.round(num(row[jC])) : null, avg_star: jSt >= 0 ? num(row[jSt]) : null, delta: dl, google_name: jG >= 0 ? String(row[jG] ?? "").trim() || null : null, synced_at: startedAt });
    }
    const llist = [...listings.values()];
    for (let i = 0; i < llist.length; i += 500) { const { error } = await sb.from("kd_google_review_listings").upsert(llist.slice(i, i + 500), { onConflict: "store_id,listing_name,fetched_on" }); if (error) throw new Error("kd_google_review_listings upsert失敗: " + error.message); }
    // 店舗合計（同じ取得日の看板を合算）
    const snaps = new Map<string, any>();
    for (const l of llist) {
      const k = `${l.store_id}|${l.fetched_on}`;
      const a = snaps.get(k) ?? { store_id: l.store_id, fetched_on: l.fetched_on, names: [] as string[], total: 0, hasTotal: false, starW: 0, starN: 0, delta: 0, hasDelta: false, synced_at: startedAt };
      a.names.push(l.listing_name);
      if (l.total_count !== null && !isNaN(l.total_count)) { a.total += l.total_count; a.hasTotal = true; if (l.avg_star !== null && !isNaN(l.avg_star)) { a.starW += l.avg_star * l.total_count; a.starN += l.total_count; } }
      if (l.delta !== null && !isNaN(l.delta)) { a.delta += l.delta; a.hasDelta = true; }
      snaps.set(k, a);
    }
    const slist = [...snaps.values()].map((a) => ({ store_id: a.store_id, fetched_on: a.fetched_on, store_name_raw: a.names.join("+"), total_count: a.hasTotal ? a.total : null, avg_star: a.starN > 0 ? Math.round((a.starW / a.starN) * 100) / 100 : null, delta: a.hasDelta ? a.delta : null, synced_at: a.synced_at }));
    for (let i = 0; i < slist.length; i += 500) { const { error } = await sb.from("kd_google_review_snapshots").upsert(slist.slice(i, i + 500), { onConflict: "store_id,fetched_on" }); if (error) throw new Error("kd_google_review_snapshots upsert失敗: " + error.message); }
    const note = [unresolved.size ? `店舗名未対応: ${[...unresolved].join("、")}` : "", dr.length ? "" : "ダイニーDB 0行", rr.length ? "" : "口コミ推移ログ 0行"].filter(Boolean).join(" / ");
    await finishRun(sb, runId, true, dlist.length + llist.length, note || undefined);
    return { ok: true, dinii_rows: dlist.length, dinii_skipped: diniiSkipped, dinii_header: DH.slice(0, 8), review_rows: slist.length, review_listing_rows: llist.length, review_header: RH, unresolved: [...unresolved] };
  } catch (e) {
    await finishRun(sb, runId, false, 0, String(e), "kd_reviews");
    return { ok: false, error: String(e) };
  }
}

// ============== op=verify_carry: 入金の繰越をGAS(depositCarry)とkd_deposit_carry_vで突合（読み取り専用・2026-10-05） ==============
// 旧経路(GAS depositCarry=シート全期間走査)と新経路(kd_)の数字が同じ定義で一致しているかを確認するための検査op。
// body.before省略時は当月1日(JST)。差異のある店舗だけ返す（全店一致ならmismatch=[]）。
async function verifyCarry(sb: any, body: any) {
  const before: string = typeof body.before === "string" ? body.before : jstToday().slice(0, 7) + "-01";
  const res = await dashAuthed(sb, "depositCarry", { before });
  if (!res.ok) return { ok: false, error: "GAS depositCarry失敗: " + (res.error ?? "") };
  const { idByName } = await loadStoreMaps(sb);
  const gas = new Map<string, { cash: number; dep: number }>();
  const unresolved: string[] = [];
  for (const r of (res.carry ?? []) as any[]) {
    const id = idByName.get(String(r[0] ?? "").trim());
    if (!id) { unresolved.push(String(r[0])); continue; }
    const cur = gas.get(id) ?? { cash: 0, dep: 0 };
    cur.cash += Number(r[1]) || 0; cur.dep += Number(r[2]) || 0; gas.set(id, cur);
  }
  const ym = before.slice(0, 7);
  const { data: kd } = await sb.from("kd_deposit_carry_v").select("store_id,cash_before,deposit_before,carry").eq("year_month", ym);
  const mismatch: any[] = []; let compared = 0;
  for (const k of (kd ?? []) as any[]) {
    const g = gas.get(k.store_id); if (!g) continue;
    compared++;
    const dc = Math.round(Number(k.cash_before) - g.cash), dd = Math.round(Number(k.deposit_before) - g.dep);
    if (Math.abs(dc) > 1 || Math.abs(dd) > 1) mismatch.push({ store_id: k.store_id, cash_diff: dc, deposit_diff: dd, kd_cash: Number(k.cash_before), gas_cash: g.cash, kd_dep: Number(k.deposit_before), gas_dep: g.dep });
  }
  return { ok: true, before, compared, mismatch, gas_stores: gas.size, unresolved_gas_stores: unresolved };
}

// ============== op=diag_detail_cov: 明細(dinii.orders)の月別カバレッジを返す読み取り専用の診断（2026-10-06・明細kd_化の規模見積り用） ==============
async function diagDetailCov(sb: any) {
  const res = await dashAuthed(sb, "data", { keys: "明細カバレッジ" });
  if (!res.ok) return { ok: false, error: "data取得失敗: " + (res.error ?? "") };
  const sh = res.sheets?.["明細カバレッジ"] ?? [];
  return { ok: true, header: sh[0] ?? null, rows: sh.slice(1) };
}

// ============== op=run_status: 指定jobの直近のkd_sync_runsを返す（長時間opの完了待ち用・読み取り専用） ==============
async function runStatus(sb: any, body: any) {
  const job = String(body.job ?? "");
  if (!job) return { ok: false, error: "jobが必要です" };
  const { data, error } = await sb.from("kd_sync_runs").select("id,job,status,rows,error,started_at,finished_at,period_from,period_to")
    .eq("job", job).order("started_at", { ascending: false }).limit(1);
  if (error) return { ok: false, error: error.message };
  return { ok: true, run: data?.[0] ?? null };
}

// ============== op=sessions_cleanup: ds_sessionsの期限切れ行を削除（A-11・2026-09-18） ==============
async function cleanupSessions(sb: any) {
  const { error, count } = await sb.from("ds_sessions").delete({ count: "exact" }).lt("expires_at", new Date().toISOString());
  if (error) return { ok: false, error: error.message };
  return { ok: true, deleted: count ?? 0 };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = svc();
    const authHeader = req.headers.get("Authorization") ?? "";
    const isServiceRole = authHeader.includes(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? " ");

    let body: any = {};
    try { body = await req.json(); } catch { /* ボディなし */ }

    if (!isServiceRole) {
      // GAS（保存直後の即時反映）専用の狭い入口: op=entries だけを BQ_LOAD_TOKEN（GASのスクリプトプロパティと同じ値）で許可。
      // 他のopは従来どおりservice_roleのみ。即応答して裏で更新する（GAS側の保存処理を待たせない）。
      const tk = Deno.env.get("BQ_LOAD_TOKEN") ?? "";
      if (body?.op === "entries" && tk && String(body.token ?? "").trim() === tk.trim()) {
        const kinds = (Array.isArray(body.kinds) ? body.kinds : []).filter((k: unknown) => ["pl", "spot", "loan", "media", "ad"].includes(String(k)));
        const b2 = { op: "entries", kinds: kinds.length ? kinds : ["pl", "spot", "loan"], months: body.months };
        // pl_source='entries'（正本切替後）のPLは、自動行のstg_pl取込→kd_pl_entries→kd_pl_monthly_summaryまで一括で作り直す
        // （同時実行を避けるため、実行中のPL月次があれば最大90秒待ってから）
        const { data: fl } = await sb.from("app_secrets").select("value").eq("key", "pl_source").maybeSingle();
        const plAll = (fl?.value ?? "").trim() === "entries" && b2.kinds.includes("pl");
        if (plAll) b2.kinds = b2.kinds.filter((k: string) => k !== "pl");
        const work = (async () => {
          if (plAll) {
            for (let i = 0; i < 18; i++) {
              const { data: run } = await sb.from("kd_sync_runs").select("id").eq("job", "kd_pl_monthly_summary").eq("status", "running")
                .gte("started_at", new Date(Date.now() - 3 * 60000).toISOString()).limit(1);
              if (!run?.length) break;
              await new Promise((r) => setTimeout(r, 5000));
            }
            await refreshPlMonthly(sb, {});
          }
          if (b2.kinds.length) await refreshEntries(sb, b2);
        })();
        // deno-lint-ignore no-explicit-any
        (globalThis as any).EdgeRuntime?.waitUntil(work);
        return json({ ok: true, started: true, job: "entries", kinds: [...b2.kinds, ...(plAll ? ["pl"] : [])] }, 202);
      }
      return json({ ok: false, error: "権限がありません（service_roleのみ）" }, 403);
    }

    let result: any;
    switch (body.op) {
      case "reservation_daily": result = await refreshReservationDaily(sb, body); break;
      case "dashboard_daily": result = await refreshDashboardDaily(sb, body); break;
      case "home_kpi": result = await refreshHomeKpi(sb); break;
      case "unresolved_notify": result = await notifyUnresolved(sb); break;
      case "store_monthly": result = await refreshStoreMonthly(sb); break;
      case "ad_monthly": result = await refreshAdMonthly(sb); break;
      case "delivery_daily": result = await refreshDeliveryDaily(sb, body); break;
      case "detail_daily": {
        // 長い窓(31日=約1.5〜3分)はEdge Functionのリクエスト待ち上限(150秒)を超えるため、async:trueなら即応答して裏で続行する
        // （完了は op=run_status で kd_sync_runs を見る）。通常のcron(取込完了ドリブン)は直近の短い窓のため同期で足りる。
        if (body.async === true) {
          // deno-lint-ignore no-explicit-any
          (globalThis as any).EdgeRuntime?.waitUntil(refreshDetailDaily(sb, body));
          result = { ok: true, started: true, job: "detail_daily", from: body.from, to: body.to };
        } else result = await refreshDetailDaily(sb, body);
        break;
      }
      case "pl_monthly": result = await refreshPlMonthly(sb, body); break;
      case "media_monthly": result = await refreshMediaMonthly(sb, body); break;
      case "entries": result = await refreshEntries(sb, body); break;
      case "gas_sync": result = await gasSync(body); break;
      case "diag_pl_rows": {   // 診断(読み取りのみ): GAS bqGetPL(stg_pl)の生の行を年月・メモ部分一致で絞って返す
        const r = await dashAuthed(sb, "bqGetPL");
        const rows: any[][] = r?.sheets?.PL ?? [];
        const ym = String(body.ym ?? ""); const memoLike = String(body.memo ?? ""); const storeLike = String(body.store ?? "");
        result = { ok: !!r?.ok, total: rows.length, rows: rows.slice(1).filter((x) => (!ym || ymOf(x[0]) === ym) && (!memoLike || String(x[5] ?? "").includes(memoLike)) && (!storeLike || String(x[1] ?? "").includes(storeLike))).slice(0, 60) };
        break;
      }
      case "shiire_preview": result = await shiirePreview(sb, body); break;
      case "dash_target_sync": {   // dash-syncの目標・目標月次だけ反映を起動（BQ_LOAD_TOKEN認証）。完了を待つ
        const tk = Deno.env.get("BQ_LOAD_TOKEN") ?? "";
        const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/dash-sync`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "target_sync", token: tk }) });
        result = { ok: r.ok, status: r.status, note: "dash-syncは裏で実行（結果はdash_sync_log）" };
        break;
      }
      case "diag_target_header": {   // 診断: GAS action=data の目標/目標月次の見出しと先頭行（dash-syncの列名一致の確認用・読み取りのみ）
        const r = await dashAuthed(sb, "data", { keys: "目標,目標月次", months: Number(body.months) || 2 });
        result = r?.ok ? { ok: true, sheets: Object.fromEntries(Object.entries(r.sheets ?? {}).map(([k, v]: any) => [k, { rows: (v as any[]).length, header: (v as any[])[0], sample: (v as any[]).slice(1, 3) }])) } : { ok: false, error: r?.error ?? "取得失敗" };
        break;
      }
      case "pl_auto_sync": result = await autoSyncFromStgPl(sb, body.dry === true, body.dry === true && typeof body.ignore_from === "string" ? body.ignore_from : undefined); break;
      case "pl_seisan_direct": result = await seisanDirectSync(sb, body.dry !== false, body.dry !== false && typeof body.from === "string" && /^\d{4}-\d{2}$/.test(body.from) ? body.from : undefined); break;   // 既定は試し実行（書かない・記録もしない）
      case "pl_import": {   // 正本pl_entriesへの1回限りの取り込み（kd_pl_entriesから）。force=trueで既存があっても追加
        const { data, error } = await sb.rpc("pl_entries_import_from_kd", { p_actor: String(body.actor ?? "import"), p_force: body.force === true, p_reset: body.reset === true });
        result = error ? { ok: false, error: error.message } : data; break;
      }
      case "deposit_monthly": result = await refreshDepositMonthly(sb); break;
      case "sessions_cleanup": result = await cleanupSessions(sb); break;
      case "due": result = await planDue(sb); break;
      case "run_status": result = await runStatus(sb, body); break;
      case "diag_detail_cov": result = await diagDetailCov(sb); break;
      case "verify_carry": result = await verifyCarry(sb, body); break;
      case "events": result = await refreshEvents(sb); break;
      case "reviews": result = await refreshReviews(sb); break;   // ダイニーDB・口コミ推移ログ→kd_（画像日報 v3・2026-11-06）   // DB_イベント→kd_events（画像日報 v2・2026-11-06）
      default: return json({ ok: false, error: "opは'reservation_daily'|'dashboard_daily'|'home_kpi'|'unresolved_notify'|'pl_monthly'|'media_monthly'|'deposit_monthly'|'store_monthly'|'ad_monthly'|'delivery_daily'|'detail_daily'|'entries'|'sessions_cleanup'|'due'のいずれかが必須です" }, 400);
    }
    // 2026-09-03修正: ok:falseの結果をHTTP 200で返してしまうとGitHub Actions側のHTTP_CODEチェックを
    // すり抜けて「success」表示のまま失敗が握りつぶされる（実際にdashboard_dailyの失敗がこれで見逃されていた）。
    // 失敗時は必ず500を返す。
    return json(result, result?.ok ? 200 : 500);
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
