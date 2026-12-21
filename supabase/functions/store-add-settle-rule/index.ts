// 店舗追加フォーム → 精算書の設定（仕訳の型）を自動で用意する Edge Function【下書き・未配置】（担当F・2026-12-21）
//
// 呼ぶ人: 店舗追加フォーム（store-add.html）。登録の直後と、進み具合の画面の「精算書の設定を用意する」から。
// 入力(JSON): { store_id }
// 出力(JSON): { ok, status, label, reasons?, candidates?, terms_check?, rule_id? }
//   status: ready（用意できた）／needs_review（確認が必要・理由つき）／waiting（精算の条件の登録待ち）／not_needed（直営）／error（できなかった）
//
// 決まり:
//  ・失敗しても店の登録は成功のまま（この関数は登録の後に呼ばれる。エラーも HTTP 200 の { ok:false, status:"error" } で返す）。
//  ・呼べる人は、店舗追加の管理者（本部・社長・マスター）だけ。呼んだ人のログインで smv2_settle_rule_state を通して確かめる。
//  ・型の作成は service_role で seisan_rule_ensure(店ID, true, null) を 1 回。自動では補助科目を選ばない（補助科目は画面から本部・マスターが入れる）。
//  ・自動でできた分は本部タスクにしない。要確認のときだけ、例外タスク（hq_create_exception_task・キー settle_rule:<店ID>）を 1 件作る。用意できたら自動で完了にする。
//  ・何回呼んでも安全（seisan_rule_ensure は、自分の型があれば作り直さない）。
import { createClient } from "npm:@supabase/supabase-js@2";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const URL_ = Deno.env.get("SUPABASE_URL")!;
const svc = () => createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const userClient = (req: Request) =>
  createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });

const TASK_REASON = "settle_rule_needs_review";
const FAIL = "精算書の設定だけできませんでした（店の登録は成功しています）";

type Out = { status: string; label: string; reasons?: string[]; candidates?: string[]; terms_check?: string; rule_id?: string };

function classify(d: any): Out {
  const res = String(d?.result ?? "");
  const reasons = Array.isArray(d?.undecided) ? d.undecided.map(String) : [];
  const candidates = Array.isArray(d?.candidates) ? d.candidates.map(String) : [];
  const terms_check = d?.terms_check ? String(d.terms_check) : undefined;
  if (res === "activated" || res === "exists_active" || (res === "created" && d?.active === true))
    return { status: "ready", label: "精算書の設定を用意しました", rule_id: d?.rule_id, terms_check };
  if (res === "created" || res === "exists_pending")
    return { status: "needs_review", label: "確認が必要です", reasons, candidates, rule_id: d?.rule_id, terms_check };
  if (res === "exists_manual_inactive")
    return { status: "needs_review", label: "確認が必要です", reasons: ["人が止めた設定があります（自動では変えません）"], rule_id: d?.rule_id };
  if (res === "skipped_direct_store") return { status: "not_needed", label: "直営なので、精算書の設定は不要です" };
  if (res === "no_store_or_no_settle_store")
    return { status: "waiting", label: "精算の条件の登録（担当C）を待っています。登録されたあと、もう一度「精算書の設定を用意する」を押してください" };
  return { status: "error", label: FAIL };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let body: any = {};
  try { body = await req.json(); } catch { /* 空でもよい */ }
  const storeId = String(body?.store_id ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storeId))
    return json({ ok: false, status: "error", label: "店の指定が正しくありません" }, 400);
  if (!req.headers.get("Authorization")) return json({ ok: false, status: "error", label: "ログインが必要です" }, 401);

  try {
    // 呼んだ人が、店舗追加の管理者か（そうでなければ関数が例外を返す）
    const chk = await userClient(req).rpc("smv2_settle_rule_state", { p_store: storeId });
    if (chk.error) return json({ ok: false, status: "error", label: "権限がありません（本部・社長・マスターのみ）" }, 403);

    const sv = svc();
    const { data, error } = await sv.rpc("seisan_rule_ensure", { p_store_id: storeId, p_apply: true, p_payable_sub: null });
    if (error) return json({ ok: false, status: "error", label: FAIL, detail: error.message });
    const out = classify(data);

    // 要確認のときだけ本部タスク（1店1件・同じ店で何度呼んでも増えない）。用意できたら自動で完了にする
    const key = "settle_rule:" + storeId;
    if (out.status === "needs_review") {
      const { data: st } = await sv.from("stores").select("name, corporations:corporation_id(name)").eq("id", storeId).maybeSingle();
      const corp = (st as any)?.corporations?.name ?? "N-Style";
      const why = (out.reasons ?? []).slice(0, 2).join(" / ").slice(0, 80);
      const t = await sv.rpc("hq_create_exception_task", {
        p_title: `精算書の設定の確認: ${(st as any)?.name ?? "新しい店"}${why ? "（" + why + "）" : ""}`,
        p_reason: TASK_REASON, p_corp: corp, p_key: key,
      });
      if (t.error) console.error("task create failed", t.error.message);   // タスクが作れなくても、画面には要確認を返す
    } else if (out.status === "ready") {
      await sv.rpc("hq_resolve_exception_task", { p_reason: TASK_REASON, p_key: key });
    }
    return json({ ok: true, ...out });
  } catch (e) {
    return json({ ok: false, status: "error", label: FAIL, detail: String((e as Error)?.message ?? e).slice(0, 200) });
  }
});
