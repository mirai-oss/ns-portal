// GMOあおぞらの取り込み: ［取り込みを開始］と、確認コード（メールトークン）の入力（2026-12-14・社長依頼）。
//   通知を出すのは ns-daily-import の lib/gmo-slack.js。ここは受付だけ（銀行には接続しない）。
//   操作できるのは社長（role=CEO）だけ。コードは gmo_otp に一時的に置き、ログ・監査・返事には出さない。
type Actor = { user_id: string; role: string };
type Deps = {
  text: (s: string) => Response;
  json: (o: unknown) => Response;
  ephemeral: (msg: string, responseUrl?: string) => Response;
  openModal: (triggerId: string, view: unknown, responseUrl?: string) => Promise<Response>;
  waitUntil: (p: Promise<unknown>) => void;
  sendSlack: (b: Record<string, unknown>) => Promise<unknown>;
};
// deno-lint-ignore no-explicit-any
type Ctx = { sb: any; payload: any; actor: Actor; value: any };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 全角の英数字を半角にして、空白を除く。形が違えば null */
export function normalizeCode(v: unknown): string | null {
  const s = String(v ?? "").replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[\s　-]/g, "");
  return /^[A-Za-z0-9]{4,12}$/.test(s) ? s : null;
}
export const canOperateGmo = (actor: Actor) => actor.role === "CEO";
const DENY = "GMO の取り込みは社長だけが操作できます";

export function gmoOtpHandlers(d: Deps) {
  return {
    "gmo.start": async ({ sb, payload, actor }: Ctx): Promise<Response> => {
      const ru: string | undefined = payload.response_url;
      if (!canOperateGmo(actor)) return d.ephemeral(DENY, ru);
      // 押した投稿（親）を控える: 入力ボタンと結果は、このスレッドに返す
      const threadTs = String(payload.message?.thread_ts ?? payload.message?.ts ?? "");
      const { data: parent } = await sb.from("notification_deliveries").select("id,channel_key")
        .eq("slack_ts", threadTs).eq("slack_channel_id", String(payload.channel?.id ?? "")).maybeSingle();
      const slackUser = String(payload.user?.id ?? "");
      const { error } = await sb.from("import_run_requests").insert({
        job: "gmo-bank", status: "pending", requested_by: actor.user_id,
        notify_ref: { kind: "gmo", thread_ts: threadTs, slack_user: slackUser, parent_id: parent?.id ?? null },
      });
      if (error) return d.ephemeral(String(error.code) === "23505" ? "すでに取り込みを依頼中です。このまま少しお待ちください。" : "依頼を出せませんでした。", ru);
      if (!parent?.channel_key || !threadTs) return d.ephemeral("受け付けました。まもなく［確認コードを入力］ボタンが出ます。", ru);
      d.waitUntil(d.sendSlack({
        action: "send", channel_key: parent.channel_key, thread_ts: threadTs, source: "slack-interact", event: "gmo_otp",
        text: `<@${slackUser}> ▶ 受け付けました。30秒ほどで、ここに［確認コードを入力］ボタンが出ます。`,
      }).catch(() => {}));
      return d.text("");
    },
    "gmo.otp.open": async ({ sb, payload, actor, value }: Ctx): Promise<Response> => {
      const ru: string | undefined = payload.response_url;
      if (!canOperateGmo(actor)) return d.ephemeral(DENY, ru);
      const id = String(value?.id ?? "");
      if (!UUID.test(id)) return d.ephemeral("このボタンは使えません。", ru);
      const { data } = await sb.from("gmo_otp").select("status,expires_at").eq("id", id).maybeSingle();
      if (!data || data.status !== "waiting" || Date.parse(data.expires_at) <= Date.now()) return d.ephemeral("この入力は締め切られています。必要なら［取り込みを開始］を押し直してください。", ru);
      return await d.openModal(payload.trigger_id, {
        type: "modal", callback_id: "gmo.otp.submit", private_metadata: JSON.stringify({ id }),
        title: { type: "plain_text", text: "GMO 確認コード" }, submit: { type: "plain_text", text: "送る" }, close: { type: "plain_text", text: "閉じる" },
        blocks: [{ type: "input", block_id: "code", label: { type: "plain_text", text: "メールに届いた確認コード" }, element: { type: "plain_text_input", action_id: "code", max_length: 20 } }],
      }, ru);
    },
    "gmo.otp.submit": async ({ sb, payload, actor }: Ctx): Promise<Response> => {
      const fail = (m: string) => d.json({ response_action: "errors", errors: { code: m } });
      if (!canOperateGmo(actor)) return fail(DENY);
      let id = "";
      try { id = String(JSON.parse(payload.view?.private_metadata ?? "{}").id ?? ""); } catch { /* 下で弾く */ }
      const code = normalizeCode(payload.view?.state?.values?.code?.code?.value);
      if (!UUID.test(id)) return fail("この入力は使えません。閉じてください。");
      if (!code) return fail("英数字のコードを入れてください");
      const { data, error } = await sb.from("gmo_otp").update({ code, status: "submitted", submitted_by: actor.user_id })
        .eq("id", id).eq("status", "waiting").gt("expires_at", new Date().toISOString()).select("id");
      if (error || !data?.length) return fail("締め切られています。閉じて［取り込みを開始］を押し直してください。");
      return d.json({ response_action: "clear" });
    },
  };
}
