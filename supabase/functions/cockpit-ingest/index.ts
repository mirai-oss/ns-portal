// =============================================================
// cockpit-ingest（担当H専任・2026-08-31）
// 各PCのai-cockpit CLIからheartbeat・進捗・イベントを受け取り、
// ck_devices / ck_sessions / ck_tasks / ck_events を更新する（service role・RLS通過）。
// 認証: app_secrets の 'cockpit_ingest_token'（値はSQL Editorでのみ投入・コードに書かない）
// 段階3の下書き（2026-12-16・担当E・未配備）: 送り直しに耐える（idempotency_key で二重にならない）／更新の失敗を隠さない（500で返す）／
//   担当ID・画面のID・クライアント時刻を台帳に残す。担当ごとの鍵（ck_agent_keys・名前をサーバーが決める）は次の段階。
// デプロイ: supabase functions deploy cockpit-ingest --no-verify-jwt
//   （独自トークン認証のためJWT検証は使わない。トークン不一致は401で拒否）
// =============================================================
import { createClient } from "npm:@supabase/supabase-js@2";
import { larkPost, notifyTaskEvent } from "../_shared/cockpit.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const AGENT_ID_RE = /^(agent-[a-z]|orchestrator|window|mac-mini|audit|owner)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGES = ["impl", "test", "prod", "screen"];
const EVIDENCE_KINDS = ["commit", "worklog", "query", "screen", "owner_ok"];
const sha256hex = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))).map((x) => x.toString(16).padStart(2, "0")).join("");
const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "POSTのみ" }, 405);

  let b: any;
  try { b = await req.json(); } catch (_) { return json({ ok: false, error: "JSONを読めません" }, 400); }

  const sb = svc();
  const idem: string | null = b.idempotency_key ? String(b.idempotency_key).slice(0, 64) : null;
  const agentIdRaw = String(b.agent_id ?? "").trim().toLowerCase();
  const agentId = AGENT_ID_RE.test(agentIdRaw) ? agentIdRaw : "";   // 決まった形だけ受ける
  // DB の拒否（完了の関所＝P0001・チェック違反＝23514 など）は「何度送っても同じ」なので 422。それ以外は 500（送り直せる）
  const isReject = (e: any) => !!e && (e.code === "P0001" || /^(22|23)/.test(String(e.code ?? "")));
  const failStatus = (e: any) => (isReject(e) ? 422 : 500);
  // 送り直し（同じ idempotency_key）は、副作用を起こさず「受け取り済み」と返す
  const seenRow = async (): Promise<any | null> => {
    if (!idem) return null;
    const { data } = await sb.from("ck_events").select("id,metadata,agent_id").eq("idempotency_key", idem).limit(1);
    return data && data.length ? data[0] : null;
  };
  const seen = async (): Promise<boolean> => !!(await seenRow());
  // 同じ key がすでにある: 受領（instruction_received）だけは「同じ画面の送り直し」か「別の画面が先に受け取った」かを区別する
  const dupReply = (first: any) =>
    b.event_type === "instruction_received" && first && (first.metadata?.host_session_id ?? "") !== (b.host_session_id ?? "")
      ? json({ ok: false, already_received: true, by: first.agent_id ?? "", error: "すでに別の画面が受け取っています。始めないでください" }, 409)
      : json({ ok: true, duplicate: true });

  // トークン照合
  const { data: sec } = await sb.from("app_secrets").select("value").eq("key", "cockpit_ingest_token").maybeSingle();
  const expected = (sec?.value ?? "").trim();
  if (!expected || (b.token ?? "").trim() !== expected) return json({ ok: false, error: "認証エラー" }, 401);

  // タスク一覧（読み取り専用）: AIセッションが「ユーザーの完了報告を代理完了する」際に
  // TK番号を確認するためのアクション（2026-08-31追加。ai-cockpit list から呼ばれる）
  if (b.list_tasks) {
    const cols = b.full
      ? "task_no,title,status,assignee_name,priority,blocker,on_done_note,unblocks,due_at"
      : "task_no,title,status,assignee_name,priority,blocker";
    let q = sb.from("ck_tasks").select(cols).order("task_no");
    if (!b.include_done) q = q.not("status", "in", "(done,cancelled)");
    const { data: rows } = await q;
    return json({ ok: true, tasks: rows ?? [] });
  }

  // タスク登録（AIセッションが新しい作業を積むためのアクション。ai-cockpit add から呼ばれる）
  if (b.create_task) {
    const ct = b.create_task;
    if (!ct.title) return json({ ok: false, error: "titleが必要です" }, 400);
    const ins = {
      title: String(ct.title), description: String(ct.description ?? ""),
      priority: ["highest", "high", "mid", "low"].includes(ct.priority) ? ct.priority : "mid",
      assignee_name: String(ct.assignee_name ?? ""),
      assignee_type: ct.assignee_name === "中山" ? "human" : "ai",
      repository: String(ct.repository ?? ""), project: String(ct.project ?? ""),
      status: ["backlog", "ready", "in_progress", "waiting_human"].includes(ct.status) ? ct.status : "backlog",
      on_done_note: String(ct.on_done_note ?? ""), unblocks: String(ct.unblocks ?? ""),
    };
    if (await seen()) return json({ ok: true, duplicate: true });
    const { data: t, error } = await sb.from("ck_tasks").insert(ins).select().single();
    if (error) return json({ ok: false, error: error.message }, failStatus(error));
    const { error: evErr } = await sb.from("ck_events").insert({
      task_id: t.id, event_type: "task_create",
      message: `${b.agent_name || "AI"}がタスク作成: ${t.title}`,
      metadata: { agent: b.agent_name || "担当不明", agent_how: b.agent_how ?? "" }, agent_id: agentId, idempotency_key: idem,
    });
    if (evErr) {
      if ((evErr as any).code === "23505") { await sb.from("ck_tasks").delete().eq("id", t.id); return json({ ok: true, duplicate: true }); }
      await sb.from("ck_tasks").delete().eq("id", t.id);   // 記録できなかったので作ったタスクも戻す（送り直しで1回だけ作る）
      return json({ ok: false, error: "履歴を記録できません: " + evErr.message }, 500);
    }
    return json({ ok: true, task: "TK-" + t.task_no });
  }

  // ---- 3-2: 指示（ck_instructions）----------------------------------------------------
  // 指示の作成: 行を入れ → 履歴 instruction_created（key = instr:<id>:instruction_created:1）。送り直しは同じ id なので二重にならない
  if (b.create_instruction) {
    const ci = b.create_instruction;
    const iid = String(ci.id ?? "");
    if (!UUID_RE.test(iid)) return json({ ok: false, error: "指示の id が必要です" }, 422);
    if (!ci.title) return json({ ok: false, error: "titleが必要です" }, 422);
    const target = String(ci.target_agent_id ?? "").trim().toLowerCase();
    if (!AGENT_ID_RE.test(target)) return json({ ok: false, error: "宛先の担当IDが決まった形ではありません" }, 422);
    if (!agentId) return json({ ok: false, error: "指示を作る人（agent_id）が決まっていません" }, 422);
    let tk: any = null;
    const tno = ci.task_no != null ? String(ci.task_no).replace(/^TK-?/i, "").trim() : "";
    if (tno && /^\d+$/.test(tno)) { const { data: t } = await sb.from("ck_tasks").select("id").eq("task_no", Number(tno)).maybeSingle(); tk = t; if (!tk) return json({ ok: false, error: "そのタスクがありません" }, 422); }
    const md = String(ci.markdown ?? "");
    const { error: iErr } = await sb.from("ck_instructions").insert({
      id: iid, task_id: tk?.id ?? null, title: String(ci.title), markdown: md, target_agent: String(ci.target_agent ?? ""), target_agent_id: target,
      target_device: String(ci.target_device ?? ""), repository: String(ci.repository ?? ""), branch: String(ci.branch ?? ""), body_sha256: await sha256hex(md),
    });
    if (iErr && (iErr as any).code !== "23505") return json({ ok: false, error: "指示を作れません: " + iErr.message }, failStatus(iErr));
    const { error: eErr } = await sb.from("ck_events").insert({
      task_id: tk?.id ?? null, instruction_id: iid, event_type: "instruction_created", message: `指示を作成: ${ci.title}`,
      metadata: { agent: b.agent_name || "担当不明", agent_how: b.agent_how ?? "", target_agent_id: target }, agent_id: agentId,
      idempotency_key: `instr:${iid}:instruction_created:1`,
    });
    if (eErr && (eErr as any).code !== "23505") {
      if (!iErr) await sb.from("ck_instructions").delete().eq("id", iid);   // 履歴が入らなければ指示も戻す（送り直しで1回だけ作る）
      return json({ ok: false, error: "履歴を記録できません: " + eErr.message }, failStatus(eErr));
    }
    return json({ ok: true, instruction_id: iid, duplicate: !!iErr });
  }
  // 自分宛てで、まだ受け取っていない指示の一覧（受け取り待ち）
  if (b.list_instructions) {
    if (!agentId) return json({ ok: false, error: "担当が決まっていません（whoami で確認）" }, 422);
    const { data } = await sb.from("ck_instruction_status").select("instruction_id,title,state,last_event_at")
      .eq("target_agent_id", agentId).in("state", ["created", "sent", "sent_overdue", "send_failed"]).order("last_event_at", { ascending: true }).limit(50);
    return json({ ok: true, instructions: data ?? [] });
  }
  // 指示の本文（宛先本人か、作った人だけ）
  if (b.get_instruction) {
    const iid = String(b.get_instruction);
    if (!UUID_RE.test(iid)) return json({ ok: false, error: "指示の id が正しくありません" }, 422);
    const { data: ins } = await sb.from("ck_instructions").select("id,title,markdown,target_agent_id,body_sha256,task_id").eq("id", iid).maybeSingle();
    if (!ins) return json({ ok: false, error: "その指示がありません" }, 404);
    if (!agentId || (agentId !== ins.target_agent_id && agentId !== "orchestrator" && agentId !== "window")) return json({ ok: false, error: "この指示は読めません（宛先の担当だけ）" }, 403);
    return json({ ok: true, instruction: ins });
  }

  const deviceKey = (b.device_key ?? "").trim();
  if (!deviceKey) return json({ ok: false, error: "device_keyが必要です" }, 400);
  const now = new Date().toISOString();

  // 端末upsert（渡された項目だけ更新）
  const devPatch: Record<string, unknown> = { device_key: deviceKey, status: "online", last_seen_at: now };
  if (b.device_name) devPatch.device_name = b.device_name;
  if (b.hostname) devPatch.hostname = b.hostname;
  if (b.os) devPatch.os = b.os;
  const { data: dev, error: devErr } = await sb.from("ck_devices").upsert(devPatch, { onConflict: "device_key" }).select().single();
  if (devErr || !dev) return json({ ok: false, error: "端末を登録できません: " + (devErr?.message ?? "") }, 500);

  // 定期ジョブの実行記録（watchのジョブ収集から呼ばれる。run_keyで重複防止・失敗のみLark通知）
  if (Array.isArray(b.job_runs)) {
    let inserted = 0, skipped = 0;
    for (const jr of b.job_runs.slice(0, 50)) {
      const key = String(jr.run_key ?? "");
      if (!key) continue;
      const { data: dup } = await sb.from("ck_events").select("id")
        .eq("event_type", "job_run").eq("metadata->>run_key", key).limit(1);
      if (dup && dup.length) { skipped++; continue; }
      const d = jr.duration_sec;
      const durTxt = d != null ? (d >= 60 ? `${Math.floor(d / 60)}分${d % 60}秒` : `${d}秒`) : "-";
      const mark = jr.status === "success" ? "✅" : jr.status === "skipped" ? "⏭" : "❌";
      const { error: jrErr } = await sb.from("ck_events").insert({
        device_id: dev.id, event_type: "job_run",
        message: `${mark} ${jr.job ?? "job"}（${durTxt}）${jr.status !== "success" && jr.message ? " " + String(jr.message).slice(0, 200) : ""}`,
        metadata: { run_key: key, job: jr.job ?? "", source: jr.source ?? "", status: jr.status ?? "",
                    duration_sec: d ?? null, at: jr.at ?? "", agent: "job-watch" },
      });
      if (jrErr) return json({ ok: false, error: "ジョブ記録を書けません: " + jrErr.message, inserted, skipped }, failStatus(jrErr));   // 失敗を隠さない（道具は「送った」と覚えない）
      inserted++;
      // 2026-10-29 ユーザー指示（通知の重複整理）: 定期ジョブ失敗の Lark 通知は停止。
      // 同じ内容は ns-daily-import の「日次取込まとめ」「[タスク] 失敗」通知で届くため。ck_events への記録（画面表示）は従来どおり。
      if (false && jr.status === "failure") {
        await larkPost(sb, `【AI開発コックピット】🚨 定期ジョブ失敗: ${jr.job ?? ""}（${jr.source ?? ""}）\n${String(jr.message ?? "").slice(0, 300)}\nhttps://mirai-oss.github.io/ns-portal/portal.html`);
      }
    }
    return json({ ok: true, inserted, skipped });
  }

  // タスク解決（task_no = 'TK-12' でも '12' でもOK）
  let task: any = null;
  const taskNo = b.task_no != null ? String(b.task_no).replace(/^TK-?/i, "").trim() : "";
  if (taskNo && /^\d+$/.test(taskNo)) {
    const { data: t } = await sb.from("ck_tasks").select("*").eq("task_no", Number(taskNo)).maybeSingle();
    task = t;
  }

  // 送り直し（同じ idempotency_key）は、何も起こさず「受け取り済み」
  if (b.event_type || b.message) { const f0 = await seenRow(); if (f0) return dupReply(f0); }

  // 古い報告か？ 比べる相手は「状態を動かした記録」だけ（ただの note や hb は関係ない）。
  //   ・状態（status）を動かす報告 → 最後に状態を動かした記録（moved=status）と、画面や自動で変えた最後の時刻と比べる
  //   ・進捗だけの報告 → 状態・進捗どちらかを動かした最後の記録と比べる
  //   at_client が無い記録（画面から変えた・自動の着手可）は created_at／ck_tasks.updated_at で比べる。at_client の無い報告（古い道具・hb）は古い扱いにしない
  const atClient: string | null = b.at_client && !isNaN(Date.parse(String(b.at_client))) ? new Date(String(b.at_client)).toISOString() : null;
  const movesStatus = !!(task && (b.task_status || b.approval_title));
  const movesProgress = !!(task && !movesStatus && (b.task_assignee || b.task_unblocks !== undefined || b.task_note || b.task_due || b.task_next_action !== undefined || b.task_done_criteria !== undefined || b.progress_percent !== undefined || b.blocker !== undefined));
  let stale = false;
  if (atClient && (movesStatus || movesProgress)) {
    const latest = async (kind: string): Promise<{ t: number; created: number }> => {
      const { data } = await sb.from("ck_events").select("at_client,created_at").eq("task_id", task.id)
        .eq("metadata->>moved", kind).order("created_at", { ascending: false }).limit(20);
      let t = 0, created = 0;
      for (const r of (data ?? [])) {
        created = Math.max(created, Date.parse(r.created_at) || 0);
        t = Math.max(t, Date.parse(r.at_client ?? r.created_at) || 0);
      }
      return { t, created };
    };
    const st = await latest("status");
    const pr = await latest("progress");
    let ref = movesStatus ? st.t : Math.max(st.t, pr.t);
    // 画面や自動（ingest を通らない）で task が動いていたら、その時刻も「新しい記録」として扱う
    const upd = Date.parse(task.updated_at ?? "") || 0;
    if (upd > Math.max(st.created, pr.created) + 5000) ref = Math.max(ref, upd);
    if (ref && Date.parse(atClient) < ref) stale = true;
  }

  // セッションupsert（渡された項目だけ更新）。古い報告のときは動かさない（既存の行だけ探す）
  let sessionRow: any = null;
  if (b.session_key && stale) {
    const { data: s0 } = await sb.from("ck_sessions").select("*").eq("session_key", b.session_key).maybeSingle();
    sessionRow = s0 ?? null;
  } else if (b.session_key) {
    const patch: Record<string, unknown> = { session_key: b.session_key, device_id: dev.id, last_heartbeat_at: now, last_report_ok_at: now };
    if (agentId) patch.agent_id = agentId;
    if (b.host_session_id) patch.host_session_id = String(b.host_session_id).slice(0, 80);
    for (const k of ["agent_type", "agent_name", "repository", "branch", "status", "progress_percent",
                     "current_file", "blocker", "git_head", "changed_files_count", "changed_files"]) {
      if (b[k] !== undefined && b[k] !== null) patch[k] = b[k];
    }
    if (task) patch.current_task_id = task.id;
    const { data: s, error: sErr } = await sb.from("ck_sessions").upsert(patch, { onConflict: "session_key" }).select().single();
    if (sErr) return json({ ok: false, error: "セッションを更新できません: " + sErr.message }, failStatus(sErr));
    sessionRow = s;
  }

  // 段階の証拠（ck_task_stages）: 入力が正しいかを先に確かめる（履歴を入れる前）
  let stageIn: any = null;
  if (b.task_stage) {
    const ts = b.task_stage;
    if (!task) return json({ ok: false, error: "段階を書くには --task が必要です" }, 422);
    if (!agentId) return json({ ok: false, error: "報告した人（agent_id）が決まっていません。whoami で確認してください" }, 422);
    if (!STAGES.includes(ts.stage)) return json({ ok: false, error: "stage は impl / test / prod / screen のどれかです" }, 422);
    if (!EVIDENCE_KINDS.includes(ts.evidence_kind)) return json({ ok: false, error: "evidence-kind は commit / worklog / query / screen / owner_ok のどれかです" }, 422);
    if (!String(ts.evidence_ref ?? "").trim()) return json({ ok: false, error: "証拠（--evidence）が空です" }, 422);
    let doneBy = agentId, chk = String(ts.checked_by_agent ?? "").trim().toLowerCase();
    if (ts.stage === "prod") {
      // 本番の段階は「確認した人」が自分で記録する: 報告した人＝確認者（checked_by）、作った人（done_by）は引数。作った本人は書けない
      const NO_SELF = "作った本人は本番の記録を書けません。確認者に記録を頼んでください";
      const db = String(ts.done_by_agent ?? "").trim().toLowerCase();
      if (!AGENT_ID_RE.test(db)) return json({ ok: false, error: "--done-by（作った人）が決まった形ではありません" }, 422);
      if (db === agentId) return json({ ok: false, error: NO_SELF }, 422);
      const { data: mine } = await sb.from("ck_task_stages").select("stage").eq("task_id", task.id).in("stage", ["impl", "test"]).eq("done_by_agent", agentId);
      if (mine && mine.length) return json({ ok: false, error: NO_SELF }, 422);   // 実装・試験の記録を書いた本人も、本番は書けない
      doneBy = db; chk = agentId;
    } else if (chk && !AGENT_ID_RE.test(chk)) return json({ ok: false, error: "確認者の名前が決まった形ではありません" }, 422);
    stageIn = { task_id: task.id, stage: ts.stage, done_by_agent: doneBy, checked_by_agent: chk, evidence_kind: ts.evidence_kind, evidence_ref: String(ts.evidence_ref).slice(0, 2000), note: String(ts.note ?? "").slice(0, 1000) };
  }

  // ① 履歴を先に入れて「受け付け」を確保する（同じ key の送り直し・同時送信はここで止まる）。以降の失敗では、この履歴を消してから返す
  let evId: string | null = null, apId: string | null = null;
  const rollback = async () => {
    if (apId) await sb.from("ck_approvals").delete().eq("id", apId);   // 承認の行も消す（送り直しで2件にならない）
    if (evId) await sb.from("ck_events").delete().eq("id", evId);
  };
  if (b.event_type || b.message) {   // 純粋な heartbeat は記録しない（ノイズ防止）
    const { data: ev, error: evErr } = await sb.from("ck_events").insert({
      session_id: sessionRow?.id ?? null,
      task_id: task?.id ?? null,
      device_id: dev.id,
      instruction_id: b.instruction_id && UUID_RE.test(String(b.instruction_id)) ? String(b.instruction_id) : null,
      event_type: b.event_type ?? "note",
      message: b.message ?? "",
      metadata: { agent: b.agent_name || "担当不明", agent_how: b.agent_how ?? "", repository: b.repository ?? "", branch: b.branch ?? "", git_head: b.git_head ?? "",
                  host_session_id: b.host_session_id ?? "", ...(b.event_meta && typeof b.event_meta === "object" ? Object.fromEntries(Object.entries(b.event_meta).filter(([k]) => ["attempt", "channel", "result", "reason", "stage"].includes(k)).map(([k, v]) => [k, String(v).slice(0, 300)])) : {}),
                  ...(stale ? { stale: true } : movesStatus ? { moved: "status" } : movesProgress ? { moved: "progress" } : {}) },
      agent_id: agentId, idempotency_key: idem, at_client: atClient,
    }).select("id").single();
    if (evErr) {
      if ((evErr as any).code === "23505") return dupReply(await seenRow());   // 同時に届いた送り直し／受領の取り合い
      return json({ ok: false, error: "履歴を記録できません: " + evErr.message }, failStatus(evErr));
    }
    evId = ev?.id ?? null;
  }
  const fail = async (msg: string, e: any) => { await rollback(); return json({ ok: false, error: msg + e.message }, failStatus(e)); };

  // ② タスク更新（task_status / progress_percent / blocker が来たときだけ）。古い報告では動かさない
  let doneNow = false;
  if (!stale && task && (b.task_status || b.task_assignee || b.task_unblocks !== undefined || b.task_note || b.task_due || b.task_next_action !== undefined || b.task_done_criteria !== undefined || b.progress_percent !== undefined || b.blocker !== undefined)) {
    const tp: Record<string, unknown> = { updated_at: now };
    if (b.task_assignee) { tp.assignee_name = String(b.task_assignee); tp.assignee_type = b.task_assignee === "中山" ? "human" : "ai"; }
    if (b.task_unblocks !== undefined && b.task_unblocks !== null) tp.unblocks = String(b.task_unblocks);
    if (b.task_note) tp.on_done_note = String(b.task_note);
    if (b.task_next_action !== undefined && b.task_next_action !== null) tp.next_action = String(b.task_next_action).slice(0, 2000);
    if (b.task_done_criteria !== undefined && b.task_done_criteria !== null) tp.done_criteria = String(b.task_done_criteria).slice(0, 4000);
    if (["highest", "high", "mid", "low"].includes(b.task_priority)) tp.priority = b.task_priority;
    if (b.task_due) {
      const d = String(b.task_due);
      tp.due_at = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d + "T00:00:00+09:00" : d;
    }
    if (b.task_status) { tp.status = b.task_status; if (b.task_status === "done") { tp.completed_at = now; tp.progress_percent = 100; } }
    if (b.progress_percent !== undefined && b.progress_percent !== null) tp.progress_percent = b.progress_percent;
    if (b.blocker !== undefined && b.blocker !== null) tp.blocker = b.blocker;
    const { error: upErr } = await sb.from("ck_tasks").update(tp).eq("id", task.id);
    if (upErr) return await fail("タスクを更新できません: ", upErr);   // 完了の関所の拒否＝422（履歴・通知なし）／それ以外＝500（送り直せる）
    doneNow = true;
  }

  // ②b 段階の証拠を書く（完了したタスクの段階は追記専用・本番は確認者が別人であること＝DBが守る → 拒否は 422）
  if (stageIn) {
    const { error: stErr } = await sb.from("ck_task_stages").upsert(stageIn, { onConflict: "task_id,stage" });
    if (stErr) return await fail("段階を記録できません: ", stErr);
  }

  // ③ 承認依頼（approval_title があるとき）→ ck_approvals に積んで確認待ちへ
  if (b.approval_title) {
    const { data: ap, error: apErr } = await sb.from("ck_approvals").insert({
      task_id: task?.id ?? null, session_id: sessionRow?.id ?? null,
      kind: b.approval_kind ?? "other", title: b.approval_title, detail: b.approval_detail ?? "",
      recommendation: String(b.approval_recommendation ?? "").slice(0, 1000), reason: String(b.approval_reason ?? "").slice(0, 2000),
      options: Array.isArray(b.approval_options) ? b.approval_options.slice(0, 8).map((o: unknown) => String(o).slice(0, 300)) : [],
      after_action: String(b.approval_after_action ?? "").slice(0, 1000),
      expires_at: b.approval_expires_at && !isNaN(Date.parse(String(b.approval_expires_at))) ? new Date(String(b.approval_expires_at)).toISOString() : null,
    }).select("id").single();
    if (apErr) return await fail("承認依頼を記録できません: ", apErr);
    apId = ap?.id ?? null;
    if (task && !stale) {
      const { error: wErr } = await sb.from("ck_tasks").update({ status: "waiting_human", updated_at: now }).eq("id", task.id);
      if (wErr) return await fail("確認待ちへの更新ができません: ", wErr);
    }
  }

  // ④ 通知は最後に（ここまで全部うまくいったときだけ・古い報告では出さない・通知の失敗は本体を巻き戻さない）
  if (!stale) {
    try {
      // 完了/ブロックはLark通知。すでに同じ状態なら通知しない（AI代理完了→画面で再度完了などの二重通知を防ぐ）
      if (doneNow && (b.task_status === "done" || b.task_status === "blocked") && task.status !== b.task_status && !b.quiet) {
        await notifyTaskEvent(sb, b.task_status === "done" ? "task_done" : "blocked",
          { ...task, status: b.task_status }, { actor: b.agent_name ?? "", message: b.message ?? "", deviceKey });
      }
      if (b.event_type === "error") {
        await notifyTaskEvent(sb, "error", task, { actor: b.agent_name ?? "", message: b.message ?? "", deviceKey });
      }
      if (b.approval_title) {
        await notifyTaskEvent(sb, "approval_request", task,
          { actor: b.agent_name ?? "", message: b.approval_title + (b.approval_detail ? "\n" + b.approval_detail : ""), deviceKey });
      }
    } catch (_) { /* 通知の失敗は記録に影響させない */ }
  }

  // 承認状態の問い合わせ（approval_check=承認ID or タスクのpending有無）
  if (b.approval_check && task) {
    const { data: aps } = await sb.from("ck_approvals").select("id,title,status").eq("task_id", task.id)
      .order("requested_at", { ascending: false }).limit(5);
    return json({ ok: true, approvals: aps ?? [] });
  }

  return json({ ok: true, device: dev.device_key, session: sessionRow?.session_key ?? null, task: task ? "TK-" + task.task_no : null,
               ...(stale ? { stale: true, status: task?.status ?? null } : {}) });
});
