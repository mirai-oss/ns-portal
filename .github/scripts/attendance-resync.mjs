// スマレジ勤怠の「取り直し」（過去の日の打刻修正を反映する）。契約ごと・3日ずつに分けて smaregi-attendance-sync を呼ぶ。
// 1回でまとめて呼ぶと、Edge の応答の上限（150秒）で打ち切られて途中までになるため（2026-12-25 担当D）。
// ★このリポジトリは公開。応答の中身（氏名・スタッフID・契約ID）はログに出さない。件数だけを出す。
const BASE = "https://uuvsxzhpxtghojoubjcc.supabase.co";
// 2026-12-26: 5日だと本番の書き込みで150秒を超えた（人の多い契約の5日分で約150〜180秒）ため3日に。
// 試し(dry_run)は書き込まないので、時間の見積もりには使えない。
export const CHUNK_DAYS = 3;
const TIMEOUT_STATUS = [408, 504, 546];
export const rateLimited = (res) => [...(res?.errors || []), res?.supplementFirstError || ""].some((e) => /API error \([^)]*\): 429|results API 429/.test(String(e)));

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  if (!m) throw new Error("日付の形が違います（YYYY-MM-DD）: " + s);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (ymd(d) !== s) throw new Error("ありえない日付です: " + s);
  return d;
};
export const todayJst = (now = Date.now()) => ymd(new Date(now + 9 * 3600e3));

// 期間を「月をまたがない・最大 CHUNK_DAYS 日」に分ける（端数は1日だけでも別のかたまり。足すと150秒を超えうる）。
export function chunks(from, to, size = CHUNK_DAYS) {
  const out = [];
  let cur = parse(from);
  const end = parse(to);
  while (cur <= end) {
    const monthEnd = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 0));
    const last = monthEnd < end ? monthEnd : end;
    let stop = new Date(cur.getTime() + (size - 1) * 86400e3);
    if (stop > last) stop = last;
    out.push([ymd(cur), ymd(stop)]);
    cur = new Date(stop.getTime() + 86400e3);
  }
  return out;
}

// いつもの取り直しの範囲: 当月の月初〜昨日（1日は無し）＋ 1〜10日は前の月の全部。古い月が先。
export function defaultRanges(today) {
  const t = parse(today);
  const y = t.getUTCFullYear(), m = t.getUTCMonth(), day = t.getUTCDate();
  const out = [];
  if (day <= 10) out.push([ymd(new Date(Date.UTC(y, m - 1, 1))), ymd(new Date(Date.UTC(y, m, 0)))]);
  if (day >= 2) out.push([ymd(new Date(Date.UTC(y, m, 1))), ymd(new Date(Date.UTC(y, m, day - 1)))]);
  return out;
}

export async function run({ env = process.env, fetchImpl = fetch, log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now() } = {}) {
  const key = env.SR_KEY;
  if (!key) throw new Error("SR_KEY がありません");
  const dryRun = String(env.DRY_RUN || "") === "true";
  const today = todayJst(now);
  const yesterday = ymd(new Date(parse(today).getTime() - 86400e3));
  let ranges;
  if (env.DATE_FROM || env.DATE_TO) {
    const from = env.DATE_FROM || env.DATE_TO, to = env.DATE_TO || yesterday;
    if (parse(from) > parse(to)) throw new Error("開始日が終了日より後です");
    ranges = [[from, to]];
  } else ranges = defaultRanges(today);
  const head = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

  const cr = await fetchImpl(`${BASE}/rest/v1/smaregi_contracts?select=contract_id&is_active=eq.true&order=created_at`, { headers: head });
  if (!cr.ok) throw new Error("契約の一覧を読めません（HTTP " + cr.status + "）");
  const contracts = (await cr.json()).map((c) => c.contract_id);
  if (!contracts.length) throw new Error("有効な契約がありません");

  const failed = [];
  const total = { calls: 0, inserted: 0, errors: 0, changes: 0, wouldInsert: 0 };
  const jobs = ranges.flatMap(([f, t]) => chunks(f, t));
  for (const [from, to] of jobs) {
    for (let i = 0; i < contracts.length; i++) {
      const label = `${from}〜${to} 契約${i + 1}/${contracts.length}`;
      let res = null, why = "";
      for (let attempt = 1; attempt <= 2 && !res; attempt++) {
        if (attempt > 1) await sleep(60e3);
        total.calls++;
        let timedOut = false;
        try {
          const r = await fetchImpl(`${BASE}/functions/v1/smaregi-attendance-sync`, {
            method: "POST", headers: head, signal: AbortSignal.timeout(170e3),
            body: JSON.stringify({ date_from: from, date_to: to, contract_id: contracts[i], ...(dryRun ? { dry_run: true } : {}) }),
          });
          const j = await r.json().catch(() => null);
          if (r.status === 200 && j?.ok === true) res = j;
          else if (r.status === 200) { why = "処理がエラーを返した"; timedOut = true; } // 中身のエラーは呼び直さない
          else { why = `HTTP ${r.status}`; timedOut = TIMEOUT_STATUS.includes(r.status); }
        } catch (e) { timedOut = e?.name === "TimeoutError"; why = timedOut ? "時間切れ" : "通信の失敗"; }
        // 時間切れ（504・546・こちらの打ち切り）は呼び直さない: 応答が打ち切られても裏で動き続けることがあり、
        // 同じ範囲が2つ同時に走ると「スマレジ側で直接修正」の通知が二重になる。翌日の回でまた取り直される。
        const again = !res && !timedOut && attempt < 2;
        if (!res) log(`${label}: 失敗（${why}）${again ? "→ もう1回" : ""}`);
        if (timedOut) break;
      }
      if (!res) { failed.push(`${label}（${why}）`); continue; }
      total.inserted += res.inserted || 0; total.errors += res.errorCount || 0;
      total.changes += res.smaregiChangeCount || 0; total.wouldInsert += res.wouldInsertCount || 0;
      const what = dryRun ? `試し（何も書いていない） 対象${res.inserted || 0}件・新しく増える${res.wouldInsertCount || 0}件` : `OK 書き込み${res.inserted || 0}件`;
      log(`${label}: ${what}・スマレジ側の直し${res.smaregiChangeCount || 0}件・注意${res.errorCount || 0}件・${Math.round((res.elapsed_ms || 0) / 1000)}秒`);
      // スマレジの呼び出し回数の上限（429）に当たると、その人の分が取れないまま ok になるので、失敗にする（中身は出さない）
      if (rateLimited(res)) { failed.push(`${label}（スマレジの回数の上限 429）`); log(`${label}: 失敗（スマレジの回数の上限 429 が出た）`); }
    }
  }

  // 給与明細(sf_payroll_sync)の総支給額に合わせて日次の人件費を按分し直す（試しのときはしない）
  if (!dryRun) {
    const months = [...new Set(ranges.map(([f]) => f.slice(0, 7)))];
    for (const ym of months) {
      const r = await fetchImpl(`${BASE}/rest/v1/rpc/labor_cost_apply_payroll`, { method: "POST", headers: head, body: JSON.stringify({ p_ym: ym }) });
      const j = await r.json().catch(() => null);
      if (r.status === 200 && j?.ok !== false) log(`人件費の按分 ${ym}: OK`);
      else { failed.push(`人件費の按分 ${ym}（HTTP ${r.status}）`); log(`人件費の按分 ${ym}: 失敗（HTTP ${r.status}）`); }
    }
  }

  log(`まとめ: 呼び出し${total.calls}回・失敗${failed.length}・${dryRun ? `試し（何も書いていない） 新しく増える${total.wouldInsert}件` : `書き込み${total.inserted}件`}・直し${total.changes}件・注意${total.errors}件`);
  return { ok: failed.length === 0, failed, total, jobs, contracts: contracts.length };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  run().then((r) => {
    if (!r.ok) { console.log(`::error::勤怠の取り直しに失敗した分があります: ${r.failed.join(" / ")}`); process.exit(1); }
  }).catch((e) => { console.log(`::error::勤怠の取り直しが始められません: ${e.message}`); process.exit(1); });
}
