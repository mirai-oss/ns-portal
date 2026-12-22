// スマレジのスタッフIDを新しく登録した従業員を見つけるEdge Function
// 2026-08-30 担当B新規作成
//
// 位置づけ: ユーザー要望「従業員管理でアルバイトの方をスマレジと紐付け登録したら、
//   その人の過去の勤怠実績を自動でまとめて取得し直したい」への対応。
//   このFunction自体はスマレジAPIを呼ばない（読み取り専用の軽い判定だけ）。
//   実際の過去分取得は既存のsmaregi-attendance-sync（date_from/date_to対応済み・無変更）を
//   .github/workflows/smaregi-attendance-backfill.yml が複数回チャンク呼び出しする。
//
// 呼び出し方:
//   { } （省略）→ まだsf_attendance_backfill_doneに記録の無い人（＝新規登録者）を返す
//   { mark: true } → 現在smaregi_staff_idが設定されている人全員を「バックフィル済み」として記録する
//     （バックフィル実行後にワークフローから呼ぶ）
// 認可: CEO/HQ/マスターのユーザーJWT、またはservice_role直呼び
import { createClient } from "npm:@supabase/supabase-js@2";
import { isServiceRoleRequest, verifiedUid } from "../_shared/auth-verify.ts";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// 2026-11-15（セキュリティ修正）: これまでは jwtUid で、Authorization のトークンの「中身（sub）」を読むだけで、署名・期限を確かめていなかった
//   （この関数は verify_jwt=false で配置している）。→ _shared/auth-verify.ts の verifiedUid（Supabase Auth にトークンを渡して検証）に置きかえた。
//   サービス用の鍵の判定も、includes（部分一致）から完全一致（isServiceRoleRequest）へ。


// 人事チャンネル（slack_channels 'hq.jinji'）へ文面だけ送る。notify-slack を service_role で呼ぶ（dedupe_key で1組1回）。失敗しても判定は続ける
async function slackHq(text: string, event: string, dedupeKey: string): Promise<boolean> {
  try {
    const url = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const res = await fetch(`${url}/functions/v1/notify-slack`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key },
      body: JSON.stringify({ action: "send", channel_key: "hq.jinji", event, source: "ef:smaregi-attendance-backfill-check", text: text.slice(0, 3900), dedupe_key: dedupeKey, username: "N-Style 通知Bot", icon_emoji: ":office:" }),
    });
    const j = await res.json().catch(() => null);
    return !!j?.ok;
  } catch { return false; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = svc();
    let body: any = {};
    try { body = await req.json(); } catch { /* GET等ボディなし */ }

    const isServiceRole = isServiceRoleRequest(req);
    if (!isServiceRole) {
      const uid = await verifiedUid(req, sb);
      const { data: u } = await sb.from("users").select("role,is_master,is_active").eq("id", uid).maybeSingle();
      if (!u?.is_active || !(u.is_master || ["CEO", "HQ"].includes(u.role))) {
        return json({ ok: false, error: "権限がありません（CEO/HQ/マスターのみ）" }, 403);
      }
    }

    const { data: profs } = await sb.from("employee_profiles").select("user_id,smaregi_staff_id").not("smaregi_staff_id", "is", null);
    const all = profs ?? [];

    // 2026-12-22 担当D: 取り込み印を「人×契約（会社）」ごとにも持つ（sf_attendance_backfill_done_c）。
    //   【大事】契約ごとの印が無い人（＝兼務・移籍などで新しい契約のリンクが付いた人）が見つかっても、**取り込みは自動で走らせない**。
    //   今までの「人の印が無い新しい人」の動き（全員分を取り込み直す）は、そのまま変えない。
    //   新しい契約のリンクだけが付いた人は、人事の Slack に知らせるだけ（1組1回）。取り込みは、社長のOKのあとに、その契約だけ・リンクの開始日から手で行う。
    //   新しい表がまだ無い（DB未適用）ときは、今までどおり（通知もしない）。
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
    const { data: linkRows, error: linkErr } = await sb.from("employee_smaregi_links").select("user_id,contract_id,smaregi_staff_id,effective_from,effective_to").not("smaregi_staff_id", "is", null);
    // 同じ人・同じ契約が複数のリンク（期間違い）を持つことがある → 人×契約で1件にまとめる（開始日が最も早いもの）
    const linkMap = new Map<string, any>();
    for (const l of (linkRows ?? []) as any[]) {
      const k = `${l.user_id}|${l.contract_id}`;
      const cur = linkMap.get(k);
      if (!cur || String(l.effective_from) < String(cur.effective_from)) linkMap.set(k, l);
    }
    const links = [...linkMap.values()];
    const newDone = linkErr ? { error: linkErr, data: null } : await sb.from("sf_attendance_backfill_done_c").select("user_id,contract_id");
    const perContract = !linkErr && !newDone.error;
    const nowIso = new Date().toISOString();
    const toRow = (l: any) => ({ user_id: l.user_id, contract_id: l.contract_id, smaregi_staff_id: l.smaregi_staff_id, backfilled_at: nowIso });

    if (body.mark === true) {
      if (!all.length) return json({ ok: true, marked: 0 });
      const rows = all.map((p: any) => ({ user_id: p.user_id, smaregi_staff_id: p.smaregi_staff_id, backfilled_at: nowIso }));
      const { error } = await sb.from("sf_attendance_backfill_done").upsert(rows, { onConflict: "user_id" });
      if (error) return json({ ok: false, error: error.message }, 500);
      // この印づけは、全員分の取り込みを終えたあとに呼ばれる（全契約を取り込んだ）ので、全部の契約のリンクを「済み」にしてよい
      let markedContracts = 0;
      if (perContract && links.length) {
        const { error: ce } = await sb.from("sf_attendance_backfill_done_c").upsert(links.map(toRow), { onConflict: "user_id,contract_id" });
        if (ce) return json({ ok: false, error: ce.message }, 500);
        markedContracts = links.length;
      }
      return json({ ok: true, marked: rows.length, markedContracts });
    }

    // 手作業で、ある人×契約だけを取り込んだあとに、その1組だけを済みにする
    if (body.mark_contract && typeof body.mark_contract === "object") {
      const k = `${body.mark_contract.user_id}|${body.mark_contract.contract_id}`;
      const l = linkMap.get(k);
      if (!perContract) return json({ ok: false, error: "契約ごとの印の表がありません（DB未適用）" }, 409);
      if (!l) return json({ ok: false, error: "その人×契約のリンクが見つかりません" }, 404);
      const { error: ce } = await sb.from("sf_attendance_backfill_done_c").upsert([toRow(l)], { onConflict: "user_id,contract_id" });
      if (ce) return json({ ok: false, error: ce.message }, 500);
      return json({ ok: true, marked_contract: k });
    }

    const { data: done } = await sb.from("sf_attendance_backfill_done").select("user_id");
    const doneSet = new Set((done ?? []).map((r: any) => r.user_id));
    const pending = all.filter((p: any) => !doneSet.has(p.user_id));   // 今までと同じ: 人の印が無い人だけ（これだけがワークフローの取り込みを動かす）

    // 契約ごとの印が無い組（人の印はある人）: 通知だけ
    let pendingContracts: any[] = [];
    let notified = 0;
    if (perContract) {
      const doneC = new Set((newDone.data ?? []).map((r: any) => `${r.user_id}|${r.contract_id}`));
      pendingContracts = links
        .filter((l: any) => doneSet.has(l.user_id) && l.effective_from <= today && (!l.effective_to || l.effective_to >= today) && !doneC.has(`${l.user_id}|${l.contract_id}`))
        .map((l: any) => ({ user_id: l.user_id, contract_id: l.contract_id, effective_from: l.effective_from }));
      if (pendingContracts.length && body.notify !== false) {
        const ids = [...new Set(pendingContracts.map((x: any) => x.user_id))];
        const { data: us } = await sb.from("users").select("id,name").in("id", ids);
        const nameOf = new Map((us ?? []).map((u: any) => [u.id, u.name]));
        for (const pc of pendingContracts) {
          const text = `【勤怠の取り込み確認】${nameOf.get(pc.user_id) ?? "（名前不明）"}さんに、新しい契約（${pc.contract_id}）のスマレジのリンクが付きました（開始日 ${pc.effective_from}）。\n` +
            `過去の勤怠の取り込みは自動では行いません。必要なら、その契約だけ・リンクの開始日から取り込みます（社長のOKのあと）。取り込まないと決めたときは、担当へ「印だけ付ける」と伝えてください。`;
          if (await slackHq(text, "attendance_backfill_contract", `attendance_backfill_contract:${pc.user_id}:${pc.contract_id}`)) notified++;
        }
      }
    }
    return json({ ok: true, totalLinked: all.length, pendingCount: pending.length, pending, perContract, pendingContracts, notified });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
