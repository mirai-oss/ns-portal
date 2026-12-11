// 申請の承認を Slack で行うボタン（店舗間の仕入れ移動・従業員経費）  2026-12-01（担当F・社長依頼）
//   approval.cost.approve / .reject          店舗間移動の承認・却下（社長・本部）
//   approval.expense.approve / .reject       経費の承認・差し戻し（承認者）
//   approval.expense.receipt                 領収書の写真（1 時間だけ開けるリンクを、押した人にだけ出す）
//   approval.reject.modal                    却下の理由を書く窓の送信
//   approval.open                            「詳細確認」（URL のボタン。ここでは何もしない）
// 権限と状態の判定は DB の approval_slack_decide / approval_slack_receipts。投稿の書き換えは DB のトリガーが行う。
// slack-interact への組み込みは、import 1 行と Object.assign 1 行だけ。

export type ApprovalDeps = {
  text: (s: string, status?: number) => Response;
  json: (o: unknown, status?: number) => Response;
  openModal: (triggerId: string, view: unknown, responseUrl?: string) => Promise<Response>;
  waitUntil: (p: Promise<unknown>) => void;
  fetch?: typeof fetch;
};
type Ctx = { sb: any; payload: any; actor: { user_id: string }; notificationId: string | null; value: any };
type Kind = "cost_transfer" | "expense" | "hr_form";

export const REJECT_MODAL = "approval.reject.modal";
const RECEIPT_BUCKET = "report-photos";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function rejectView(kind: Kind, id: string, responseUrl: string | undefined) {
  return {
    type: "modal",
    callback_id: REJECT_MODAL,
    private_metadata: JSON.stringify({ kind, id, response_url: responseUrl ?? null }),
    title: { type: "plain_text", text: kind === "expense" ? "経費申請を却下" : kind === "hr_form" ? "人事変更を却下" : "移動申請を却下" },
    submit: { type: "plain_text", text: "却下する" },
    close: { type: "plain_text", text: "やめる" },
    blocks: [{
      type: "input", block_id: "reason", label: { type: "plain_text", text: "却下の理由（申請した人に伝わります）" },
      element: { type: "plain_text_input", action_id: "reason", multiline: true, max_length: 200 },
    }],
  };
}

export function approvalHandlers(d: ApprovalDeps): Record<string, (ctx: any) => Promise<Response>> {
  const http = d.fetch ?? fetch;
  // 押した人にだけ見える返信
  const reply = async (url: string | undefined, msg: string) => {
    if (!url) return;
    await http(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text: msg }) }).catch(() => {});
  };
  // 人事変更の申請（2026-12-11）だけ専用の入口 hr_form_slack_decide（権限・段階の判定は DB 側）
  const decide = (sb: any, kind: Kind, id: string, actor: string, action: "approve" | "reject", reason: string | null) =>
    kind === "hr_form"
      ? sb.rpc("hr_form_slack_decide", { p_id: id, p_actor: actor, p_action: action, p_reason: reason })
      : sb.rpc("approval_slack_decide", { p_kind: kind, p_id: id, p_actor: actor, p_action: action, p_reason: reason });

  const approve = (kind: Kind) => async ({ sb, actor, payload, value }: Ctx) => {
    const url: string | undefined = payload.response_url;
    const id = String(value?.id ?? "");
    d.waitUntil((async () => {
      if (!UUID.test(id)) return await reply(url, "対象の申請が分かりません。管理システムで確認してください。");
      const { data, error } = await decide(sb, kind, id, actor.user_id, "approve", null);
      if (error) return await reply(url, `承認できませんでした: ${error.message}`);
      if (!data?.ok) return await reply(url, `承認できませんでした: ${data?.message ?? "理由が分かりません"}`);
    })().catch((e) => reply(url, "承認の処理に失敗しました。管理システムで状態を確認してください。 " + String(e).slice(0, 100))));
    return d.text("");
  };

  const reject = (kind: Kind) => async ({ payload, value }: Ctx) => {
    const id = String(value?.id ?? "");
    if (!UUID.test(id)) { await reply(payload.response_url, "対象の申請が分かりません。管理システムで確認してください。"); return d.text(""); }
    return await d.openModal(payload.trigger_id, rejectView(kind, id, payload.response_url), payload.response_url);
  };

  return {
    "approval.cost.approve": approve("cost_transfer"),
    "approval.cost.reject": reject("cost_transfer"),
    "approval.expense.approve": approve("expense"),
    "approval.expense.reject": reject("expense"),
    "approval.hr.approve": approve("hr_form"),
    "approval.hr.reject": reject("hr_form"),
    "approval.open": async () => d.text(""),
    [REJECT_MODAL]: async ({ sb, actor, payload }: Ctx) => {
      let meta: any = {};
      try { meta = JSON.parse(payload.view?.private_metadata ?? "{}"); } catch { /* 下で対象なし */ }
      const reason = String(payload.view?.state?.values?.reason?.reason?.value ?? "").trim();
      const err = (m: string) => d.json({ response_action: "errors", errors: { reason: m.slice(0, 150) } });
      if (!reason) return err("理由を入れてください");
      if (!UUID.test(String(meta.id ?? "")) || (meta.kind !== "cost_transfer" && meta.kind !== "expense" && meta.kind !== "hr_form")) return err("対象の申請が分かりません");
      const { data, error } = await decide(sb, meta.kind, meta.id, actor.user_id, "reject", reason);
      if (error) return err(`却下できませんでした: ${error.message}`);
      if (!data?.ok) return err(data?.message ?? "却下できませんでした");
      return d.json({ response_action: "clear" });
    },
    "approval.expense.receipt": async ({ sb, actor, payload, value }: Ctx) => {
      const url: string | undefined = payload.response_url;
      const id = String(value?.id ?? "");
      d.waitUntil((async () => {
        if (!UUID.test(id)) return await reply(url, "対象の申請が分かりません。");
        const { data, error } = await sb.rpc("approval_slack_receipts", { p_id: id, p_actor: actor.user_id });
        if (error || !data?.ok) return await reply(url, `領収書を表示できません: ${error?.message ?? data?.message ?? ""}`);
        const paths: string[] = (data.paths ?? []).slice(0, 10);
        if (!paths.length) return await reply(url, "領収書の添付はありません。");
        const signed = await sb.storage.from(RECEIPT_BUCKET).createSignedUrls(paths, 3600);
        const links = (signed.data ?? []).filter((x: any) => x?.signedUrl).map((x: any, i: number) => `<${x.signedUrl}|領収書 ${i + 1} を開く>`);
        if (signed.error || !links.length) return await reply(url, "領収書を読み込めませんでした。管理システムで確認してください。");
        await reply(url, `領収書（1 時間だけ開けます）\n${links.join("\n")}`);
      })().catch(() => reply(url, "領収書を読み込めませんでした。管理システムで確認してください。")));
      return d.text("");
    },
  };
}
