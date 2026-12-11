// 人事変更の申請（給料・雇用形態・所属・交通費）を、最終承認のあとに反映する（2026-12-11 担当D）
//   呼び出し元: DB の hr_form_apply_kick（承認の直後・10分おきのやり直し）。認証 = x-notify-secret（NOTIFY_SLACK_SECRET）か service_role。
//   流れ: hr_form_apply_begin（役職・賃金の行・人件費の配分・過去月の区分の固定。DB の 1 取引）
//         → smaregi-sync wage_push（スマレジへ）→ wage_pull（スマレジを読み直して金額・適用開始日が一致するか）
//         → hr_form_apply_finish（成功= Slack のスレッドに報告／失敗= 本部タスク 1 件＋スレッドに原因）
//   デプロイ: supabase functions deploy hr-form-apply --no-verify-jwt --project-ref uuvsxzhpxtghojoubjcc --yes
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-notify-secret" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function authorized(req: Request): boolean {
  const secret = (Deno.env.get("NOTIFY_SLACK_SECRET") ?? "").trim();
  const hdr = (req.headers.get("x-notify-secret") ?? "").trim();
  if (secret && hdr && same(secret, hdr)) return true;
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  return !!SERVICE_KEY && !!bearer && same(bearer, SERVICE_KEY);
}
async function smaregi(action: string, body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/smaregi-sync`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
    body: JSON.stringify({ action, ...body }),
  });
  const j = await res.json().catch(() => null);
  return j ?? { ok: false, error: `HTTP ${res.status}` };
}
const yen = (n: number) => `${Math.round(n).toLocaleString("ja-JP")}円`;
const DIV = ["時給", "日給", "月給"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (!authorized(req)) return json({ ok: false, error: "認証が必要です" }, 401);
  let body: any = {}; try { body = await req.json(); } catch { /* 下で弾く */ }
  const id = String(body?.id ?? "");
  if (!UUID.test(id)) return json({ ok: false, error: "申請の ID が正しくありません" }, 400);
  const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  const fail = async (msg: string, result: unknown = null) => {
    await sb.rpc("hr_form_apply_finish", { p_id: id, p_ok: false, p_result: result, p_error: msg.slice(0, 480) });
    return json({ ok: false, error: msg });
  };

  const { data: b, error: be } = await sb.rpc("hr_form_apply_begin", { p_id: id });
  if (be) return await fail(`DB の反映でエラー: ${be.message}`);
  if (b?.skip) return json({ ok: true, skipped: true, message: b.error });
  if (!b?.ok) return json({ ok: false, error: b?.error ?? "DB の反映に失敗しました" });   // begin 内で失敗として記録済み

  try {
    if (b.kind === "commute") {
      // 交通費: begin がジョブ（Mac mini のスマレジ画面操作）を作った。ここでは結果を見に行く（終わっていなければ待つ。10 分おきの巡回がまた呼ぶ）
      const { data: job } = await sb.from("ui_automation_jobs").select("id,status,error,attempts,max_attempts,result").eq("id", b.job_id).maybeSingle();
      if (!job) return await fail("スマレジの画面操作ジョブが見つかりません");
      if (job.status === "failed" || job.status === "cancelled") {
        await sb.from("employee_commute_settings").update({ sync_status: "error", sync_error: String(job.error ?? "ジョブ失敗").slice(0, 300), updated_at: new Date().toISOString() }).eq("id", b.setting_id);
        return await fail(`スマレジの交通費の画面操作に失敗: ${String(job.error ?? "原因不明").slice(0, 250)}`, { job_id: job.id });
      }
      if (job.status !== "success") return json({ ok: true, waiting: true, job_status: job.status });
      const { data: lk } = await sb.from("employee_smaregi_links").select("smaregi_staff_id").eq("user_id", b.user_id).eq("contract_id", b.contract_id).is("effective_to", null).maybeSingle();
      const staff = await smaregi("staff_get", { smaregi_staff_id: lk?.smaregi_staff_id, contract_id: b.contract_id });
      if (!staff?.ok) return await fail(`スマレジの読み直しができませんでした: ${String(staff?.error ?? "不明").slice(0, 150)}`, { job_id: job.id });
      const div = ({ per_shift: "0", monthly: "1", per_day: "2" } as Record<string, string>)[String(b.pay_type)];
      const hit = (staff.transportationCostApply ?? []).find((t: any) => String(t.division) === div
        && String(t.effectiveDate ?? "").slice(0, 7) === String(b.effective_date).slice(0, 7) && Number(t.transportationCost) === Number(b.amount));
      const now = new Date().toISOString();
      if (!hit) {
        await sb.from("employee_commute_settings").update({ sync_status: "error", sync_error: "保存後の照合で不一致", updated_at: now }).eq("id", b.setting_id);
        return await fail("スマレジに保存しましたが、読み直すと金額や適用開始の月が指示と一致しませんでした。本部が確認してください", { job_id: job.id });
      }
      await sb.from("employee_commute_settings").update({ sync_status: "synced", sync_error: null, verified_at: now, updated_at: now }).eq("id", b.setting_id);
      const label = ({ per_shift: "1出勤ごと", per_day: "1日ごと", monthly: "月額" } as Record<string, string>)[String(b.pay_type)] ?? "";
      await sb.rpc("hr_form_apply_finish", { p_id: id, p_ok: true, p_result: { summary: `${label} ${yen(b.amount)}（${String(b.effective_date).slice(0, 7).replace("-", "/")} から）。スマレジも確認済みです。`, verified: true }, p_error: null });
      return json({ ok: true, kind: "commute", verified: true });
    }
    if (b.kind === "affiliation") {
      // 所属: DB（user_stores）は反映済み。スマレジの所属事業所へは日次の所属同期をこの 1 人だけ今すぐ実行して反映する
      const res = await fetch(`${SUPABASE_URL}/functions/v1/smaregi-affiliation-sync`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
        body: JSON.stringify({ mode: "apply", user_id: b.user_id }),
      });
      const j: any = await res.json().catch(() => null);
      const cs: any[] = Array.isArray(j?.contracts) ? j.contracts : [];
      const sum = (k: string) => cs.reduce((a, c) => a + Number(c?.[k] ?? 0), 0);
      if (!j?.ok || sum("errors") > 0 || cs.some((c) => c?.aborted)) return await fail(`スマレジの所属への反映に失敗: ${String(j?.error ?? cs.map((c) => c?.aborted).filter(Boolean).join(" / ") ?? "エラーがあります").slice(0, 250)}`, { sync: cs });
      if (sum("skipped") > 0) return await fail("スマレジの所属への反映を見送りました（対応するスマレジの事業所がない店舗が含まれている可能性があります）。本部が確認してください", { sync: cs });
      const done = sum("push") + sum("in_sync");
      await sb.rpc("hr_form_apply_finish", { p_id: id, p_ok: true, p_result: { summary: done > 0 ? "管理システムとスマレジの所属を更新しました。" : "管理システムの所属を更新しました（この人はスマレジの対象外です）。", sync: cs }, p_error: null });
      return json({ ok: true, kind: "affiliation" });
    }
    const push = await smaregi("wage_push", { user_id: b.user_id, contract_id: b.contract_id });
    const results: any[] = Array.isArray(push?.results) ? push.results : [];
    const failed = results.filter((x) => !x.ok);
    if (!push?.ok || failed.length) {
      const err = failed.map((x) => x.error).filter(Boolean).join(" / ") || push?.error || "スマレジへの反映に失敗しました";
      return await fail(`スマレジへの反映に失敗: ${String(err).slice(0, 300)}`, { results });
    }
    const adjusted = results.filter((x) => x.ok && x.date_adjusted);
    const { data: row } = await sb.from("employee_wage_settings").select("id,wage,division,effective_date,smaregi_wage_apply_id,sync_status,sync_error")
      .eq("user_id", b.user_id).eq("contract_id", b.contract_id).eq("division", b.division).is("store_id", null).eq("effective_date", b.effective_date).maybeSingle();
    if (!row || row.sync_status !== "synced") return await fail(`スマレジへの反映が完了していません（${row?.sync_error ?? row?.sync_status ?? "行が見つかりません"}）`, { results });
    if (adjusted.length) return await fail(`スマレジ側で適用開始日が変わりました（${adjusted.map((a) => `${a.date_adjusted.requested}→${a.date_adjusted.applied}`).join("、")}）。本部が確認してください`, { results });
    let verified = false; let note = "";
    try {
      const pull = await smaregi("wage_pull", { user_id: b.user_id, contract_id: b.contract_id });
      if (pull?.ok && Array.isArray(pull.wages)) {
        verified = pull.wages.some((w: any) => String(w.id) === String(row.smaregi_wage_apply_id) && Number(w.wage) === Number(row.wage) && String(w.effectiveDate) === String(row.effective_date));
        if (!verified) note = "スマレジを読み直したところ、金額か適用開始日が一致しませんでした";
      } else note = `読み直しができませんでした: ${pull?.error ?? "不明"}`;
    } catch (e) { note = `読み直しができませんでした: ${String(e).slice(0, 120)}`; }
    if (!verified) return await fail(note, { results });
    const summary = `${DIV[b.division] ?? ""} ${yen(b.wage)}（${String(b.effective_date).replaceAll("-", "/")}〜）。スマレジも確認済みです。`;
    await sb.rpc("hr_form_apply_finish", { p_id: id, p_ok: true, p_result: { summary, verified: true }, p_error: null });
    return json({ ok: true, verified: true });
  } catch (e) {
    return await fail(`反映中にエラー: ${String(e).slice(0, 300)}`);
  }
});
