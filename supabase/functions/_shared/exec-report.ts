// 役員日報の Slack 表示（2026-12-12 担当B・社長依頼）。純粋な関数だけ（通信しない）。
//   親投稿 ＝ 「12/12（金）　役員日報」を営業日ごとに 1 件。
//   スレッド ＝ 日報 1 通につきカード 1 枚（本文＋［✅ 既読にする］［👍 リアクション］［💬 コメント］）。
//   押した結果は管理システム（report_reads / report_likes / report_comments）に書く。名前・ID はコードに書かない（公開リポジトリ）。
export const AI_READ = "execreport.read";
export const AI_LIKE = "execreport.like";
export const AI_COMMENT = "execreport.comment";
export const CALLBACK_COMMENT = "execreport.comment.modal";

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const clean = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim().slice(0, n);
/** Slack の mrkdwn で意味を持つ記号を無効にする（本文中の < > & が、リンクや呼び出しにならないように） */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 'YYYY-MM-DD' → '12/12（金）'。読めなければそのまま返す */
export function dateLabel(reportDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(reportDate ?? ""));
  if (!m) return String(reportDate ?? "");
  const wd = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${Number(m[2])}/${Number(m[3])}（${WEEK[wd]}）`;
}
/** 親投稿の文面。label は「役員日報」（既定）。個人 DM の追加分は、DB の登録（exec_report_dm_targets.label）の文言を使う */
export const DEFAULT_LABEL = "役員日報";
export const parentText = (reportDate: string, label = DEFAULT_LABEL) => `📅 ${dateLabel(reportDate)}　${clean(label, 40) || DEFAULT_LABEL}`;
export function parentBlocks(reportDate: string, label = DEFAULT_LABEL): unknown[] {
  return [{ type: "section", text: { type: "mrkdwn", text: `*${esc(parentText(reportDate, label))}*\n_日報は、このスレッドに並びます。_` } }];
}
/** 親投稿の控えの鍵。既定の「役員日報」は送り先だけ、ほかの表題は「送り先|表題」（同じ送り先に別の表題の親が立てられる） */
export const threadKey = (channelKey: string, label = DEFAULT_LABEL) => (clean(label, 40) || DEFAULT_LABEL) === DEFAULT_LABEL ? channelKey : `${channelKey}|${clean(label, 40)}`;

/** 長い本文を section（1 つ 3000 字まで）に分ける。改行で区切り、足りなければ強制的に切る */
export function bodyChunks(body: string, max = 2800): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of String(body ?? "").split("\n")) {
    let l = line;
    while (l.length > max) { if (cur) { out.push(cur); cur = ""; } out.push(l.slice(0, max)); l = l.slice(max); }
    if ((cur ? cur + "\n" : "").length + l.length > max) { out.push(cur); cur = l; } else cur = cur ? cur + "\n" + l : l;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

export type Tally = { readers: string[]; likers: string[]; comments: number };
const names = (xs: string[]) => xs.map((x) => clean(x, 20)).filter(Boolean);
/** 既読・リアクション・コメントの集計行 */
export function tallyLine(t: Tally): string {
  const r = names(t.readers), l = names(t.likers);
  const parts = [
    `✅ 既読 ${r.length}名${r.length ? `（${r.join("・")}）` : ""}`,
    `👍 ${l.length}${l.length ? `（${l.join("・")}）` : ""}`,
    `💬 ${t.comments}件`,
  ];
  return parts.join("　");
}

export type CardOpts = { reportId: string; notificationId: string; body: string; tally: Tally; manageUrl?: string };
/** スレッドのカード（日報の本文＋集計＋ボタン）。value は slack-interact が notification_id を読んで操作の記録に使う */
export function cardBlocks(o: CardOpts): unknown[] {
  const value = JSON.stringify({ report_id: o.reportId, notification_id: o.notificationId });
  const chunks = bodyChunks(esc(o.body)).slice(0, 12);
  return [
    // expand: true = Slack が長い文章を「もっと見る」で畳まない指定（日報の全文をそのまま見せる）
    ...chunks.map((c) => ({ type: "section", expand: true, text: { type: "mrkdwn", text: c } })),
    { type: "context", elements: [{ type: "mrkdwn", text: tallyLine(o.tally) }] },
    { type: "actions", block_id: "execreport_actions", elements: [
      { type: "button", text: { type: "plain_text", text: "✅ 既読にする", emoji: true }, action_id: AI_READ, value },
      { type: "button", text: { type: "plain_text", text: "👍 リアクション", emoji: true }, action_id: AI_LIKE, value },
      { type: "button", text: { type: "plain_text", text: "💬 コメント", emoji: true }, action_id: AI_COMMENT, value },
    ] },
  ];
}
/** カードの代替テキスト（通知の一覧などに出る） */
export const cardText = (body: string) => clean(body, 150) || "役員日報";

/** コメントの入力窓 */
export function commentModal(o: { reportId: string; notificationId: string; label: string }): unknown {
  return {
    type: "modal", callback_id: CALLBACK_COMMENT,
    private_metadata: JSON.stringify({ report_id: o.reportId, notification_id: o.notificationId }),
    title: { type: "plain_text", text: "日報にコメント" }, submit: { type: "plain_text", text: "送信" }, close: { type: "plain_text", text: "閉じる" },
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*${esc(clean(o.label, 100))}*` } },
      { type: "input", block_id: "body", label: { type: "plain_text", text: "コメント" }, element: { type: "plain_text_input", action_id: "body", multiline: true, max_length: 1000 } },
    ],
  };
}
/** 送信されたコメント（空・空白だけは null） */
// deno-lint-ignore no-explicit-any
export function parseComment(view: any): string | null {
  const v = String(view?.state?.values?.body?.body?.value ?? "").replace(/\r\n/g, "\n").trim();
  return v ? v.slice(0, 1000) : null;
}
/** スレッドに残すコメントの文面 */
export const commentThreadText = (by: string, author: string, body: string) => `💬 ${clean(by, 20)}さん → ${clean(author, 20)}さんの日報へ\n${esc(clean(body, 1000))}`;
/** 管理システム側の「投稿者への通知」（日報画面のコメントと同じ文言。2026-09-05 の notifyReportAuthorOfFeedback と同じ） */
export const feedbackNoticeLike = (by: string) => `${clean(by, 20)}さんが日報に「いいね」しました`;
export const feedbackNoticeComment = (by: string, body: string) => `${clean(by, 20)}さんが日報にコメントしました:「${body.slice(0, 40)}${body.length > 40 ? "…" : ""}」`;

/** 押せる人: マスター・社長・本部・チーム長（役員チーム） */
export const canReact = (a: { role: string; is_master: boolean }) => a.is_master || ["CEO", "HQ", "TEAM"].includes(a.role);
