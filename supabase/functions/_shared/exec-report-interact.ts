// 役員日報の Slack 操作（slack-interact から呼ぶ・2026-12-12 担当B）。
//   execreport.read     ［✅ 既読にする］ → 管理システムの report_reads に書く（日報画面で開いたときと同じ）
//   execreport.like     ［👍 リアクション］ → report_likes（もう一度押すと取り消し。日報画面のいいねと同じ）
//   execreport.comment  ［💬 コメント］ → 入力窓 → report_comments に書く ＋ スレッドにも残す
//   どれも、押した人は Slack ↔ 管理システムの紐付け（user_slack）から特定済み（actor）。投稿者本人は既読・リアクションにならない。
//   書いたあと、カードの集計行（既読の人・リアクション・コメント数）を、いまの管理システムの値に合わせて書き換える。
import { AI_READ, AI_LIKE, AI_COMMENT, CALLBACK_COMMENT, tallyLine, commentModal, parseComment, commentThreadText, feedbackNoticeLike, feedbackNoticeComment, canReact, dateLabel } from "./exec-report.ts";

// deno-lint-ignore no-explicit-any
type Ctx = { sb: any; payload: any; actor: { user_id: string; role: string; is_master: boolean; name: string }; notificationId: string | null; value: any };
type Deps = {
  text: (s: string) => Response; json: (o: unknown) => Response;
  ephemeral: (msg: string, responseUrl?: string) => Response; openModal: (triggerId: string, view: unknown, responseUrl?: string) => Promise<Response>;
  waitUntil: (p: Promise<unknown>) => void; sendSlack: (b: Record<string, unknown>) => Promise<any>;
};
const plain = (s: unknown) => String(s ?? "").replace(/[\s　]+/g, "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// deno-lint-ignore no-explicit-any
async function loadReport(sb: any, reportId: unknown) {
  if (typeof reportId !== "string" || !UUID.test(reportId)) return null;
  const { data } = await sb.from("reports").select("id,kind,author_id,report_date").eq("id", reportId).maybeSingle();
  if (!data || data.kind !== "daily") return null;
  const { data: au } = await sb.from("users").select("name").eq("id", data.author_id).maybeSingle();
  return { ...data, author_name: plain(au?.name) } as { id: string; kind: string; author_id: string; report_date: string; author_name: string };
}
// deno-lint-ignore no-explicit-any
async function tally(sb: any, reportId: string, authorId: string) {
  const [rd, lk, cm] = await Promise.all([
    sb.from("report_reads").select("user_id").eq("report_id", reportId).neq("user_id", authorId),
    sb.from("report_likes").select("user_id").eq("report_id", reportId).neq("user_id", authorId),
    sb.from("report_comments").select("id", { count: "exact", head: true }).eq("report_id", reportId),
  ]);
  const ids = [...new Set([...(rd.data ?? []), ...(lk.data ?? [])].map((x: { user_id: string }) => x.user_id))];
  const { data: us } = ids.length ? await sb.from("users").select("id,name").in("id", ids) : { data: [] };
  const nm = new Map((us ?? []).map((u: { id: string; name: string }) => [u.id, plain(u.name)]));
  const pick = (xs: { user_id: string }[]) => xs.map((x) => String(nm.get(x.user_id) ?? "")).filter(Boolean);
  return { readers: pick(rd.data ?? []), likers: pick(lk.data ?? []), comments: Number(cm.count ?? 0) };
}
/** カードの集計行だけを、いまの値に書き換える（本文とボタンはそのまま） */
// deno-lint-ignore no-explicit-any
export async function refreshCard(sb: any, send: Deps["sendSlack"], notificationId: string | null, rp: { id: string; author_id: string }) {
  if (!notificationId) return;
  const { data: row } = await sb.from("notification_deliveries").select("payload").eq("id", notificationId).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const blocks = (row?.payload?.updated_blocks ?? row?.payload?.blocks) as any[] | null;
  if (!Array.isArray(blocks)) return;
  const t = await tally(sb, rp.id, rp.author_id);
  // deno-lint-ignore no-explicit-any
  const next = blocks.map((b: any) => b?.type === "context" ? { ...b, elements: [{ type: "mrkdwn", text: tallyLine(t) }] } : b);
  await send({ action: "update", notification_id: notificationId, text: String(row?.payload?.updated_text ?? row?.payload?.text ?? "役員日報"), blocks: next });
}
// deno-lint-ignore no-explicit-any
async function tellAuthor(sb: any, rp: { id: string; author_id: string }, actorId: string, bodyJa: string) {
  if (rp.author_id === actorId) return;
  // 日報画面のいいね・コメントと同じ通知（アプリ内の通知。送れなくても本体の記録は残す）
  try { await sb.from("notifications").insert({ recipient_id: rp.author_id, actor_id: actorId, type: "report_feedback", body_i18n: { ja: bodyJa }, link: { report_id: rp.id } }); } catch { /* 無視 */ }
}

export function execReportHandlers(d: Deps) {
  const guard = async (c: Ctx, forbidSelf = true) => {
    const rp = await loadReport(c.sb, c.value?.report_id);
    if (!rp) return { err: d.ephemeral("この日報が見つかりません。", c.payload.response_url) } as const;
    if (!canReact(c.actor)) return { err: d.ephemeral("この操作は、役員チーム・本部・社長だけができます。", c.payload.response_url) } as const;
    if (forbidSelf && rp.author_id === c.actor.user_id) return { err: d.ephemeral("ご自身の日報は、既読・リアクションの対象になりません。", c.payload.response_url) } as const;
    return { rp } as const;
  };
  return {
    [AI_READ]: async (c: Ctx) => {
      const g = await guard(c); if ("err" in g) return g.err;
      // 読んだ時刻は今にする（日報画面の mark_report_read と同じ。同じ人が押し直しても 1 行のまま）
      const { error } = await c.sb.from("report_reads").upsert({ report_id: g.rp.id, user_id: c.actor.user_id, created_at: new Date().toISOString() });
      if (error) return d.ephemeral("既読にできませんでした: " + error.message, c.payload.response_url);
      d.waitUntil(refreshCard(c.sb, d.sendSlack, c.notificationId, g.rp));
      return d.text("");
    },
    [AI_LIKE]: async (c: Ctx) => {
      const g = await guard(c); if ("err" in g) return g.err;
      const { data: have } = await c.sb.from("report_likes").select("user_id").eq("report_id", g.rp.id).eq("user_id", c.actor.user_id);
      if (have?.length) {
        const { error } = await c.sb.from("report_likes").delete().eq("report_id", g.rp.id).eq("user_id", c.actor.user_id);
        if (error) return d.ephemeral("取り消せませんでした: " + error.message, c.payload.response_url);
      } else {
        const { error } = await c.sb.from("report_likes").insert({ report_id: g.rp.id, user_id: c.actor.user_id });
        if (error) return d.ephemeral("リアクションできませんでした: " + error.message, c.payload.response_url);
        d.waitUntil(tellAuthor(c.sb, g.rp, c.actor.user_id, feedbackNoticeLike(plain(c.actor.name))));
      }
      // リアクションした人は読んだ人でもある（日報画面でも、開けば既読になる）
      await c.sb.from("report_reads").upsert({ report_id: g.rp.id, user_id: c.actor.user_id, created_at: new Date().toISOString() });
      d.waitUntil(refreshCard(c.sb, d.sendSlack, c.notificationId, g.rp));
      return d.text("");
    },
    [AI_COMMENT]: async (c: Ctx) => {
      const g = await guard(c, false); if ("err" in g) return g.err;
      return await d.openModal(c.payload.trigger_id, commentModal({ reportId: g.rp.id, notificationId: String(c.notificationId ?? ""), label: `${g.rp.author_name}さんの日報（${dateLabel(g.rp.report_date)}）` }), c.payload.response_url);
    },
    [CALLBACK_COMMENT]: async (c: Ctx) => {
      let meta: { report_id?: string; notification_id?: string } = {};
      try { meta = JSON.parse(c.payload.view?.private_metadata ?? "{}"); } catch { /* 下で弾く */ }
      const body = parseComment(c.payload.view);
      if (!body) return d.json({ response_action: "errors", errors: { body: "コメントを書いてください" } });
      const g = await guard({ ...c, value: { report_id: meta.report_id } }, false); if ("err" in g) return d.json({ response_action: "errors", errors: { body: "この日報にはコメントできません" } });
      const nid = meta.notification_id && UUID.test(meta.notification_id) ? meta.notification_id : null;
      const { data: ins, error } = await c.sb.from("report_comments").insert({ report_id: g.rp.id, author_id: c.actor.user_id, body }).select("id").single();
      if (error) return d.json({ response_action: "errors", errors: { body: "送れませんでした: " + error.message.slice(0, 80) } });
      d.waitUntil((async () => {
        await tellAuthor(c.sb, g.rp, c.actor.user_id, feedbackNoticeComment(plain(c.actor.name), body));
        // コメントしたら読んだことにもなる（投稿者本人は除く）
        if (g.rp.author_id !== c.actor.user_id) await c.sb.from("report_reads").upsert({ report_id: g.rp.id, user_id: c.actor.user_id, created_at: new Date().toISOString() });
        await refreshCard(c.sb, d.sendSlack, nid, g.rp);
        // スレッドにも残す（カードと同じスレッドに返信。どの日報へのコメントか分かる文面）
        if (nid) {
          const { data: row } = await c.sb.from("notification_deliveries").select("channel_key,thread_ts").eq("id", nid).maybeSingle();
          if (row?.channel_key && row?.thread_ts) {
            await d.sendSlack({ action: "send", channel_key: row.channel_key, thread_ts: row.thread_ts, text: commentThreadText(plain(c.actor.name), g.rp.author_name, body),
              event: "exec_report_comment", dedupe_key: `execreport_comment:${ins.id}`, ref: { table: "report_comments", id: ins.id } });
          }
        }
      })());
      return d.text("");
    },
  };
}
