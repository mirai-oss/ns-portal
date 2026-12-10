// 店舗チャンネルの「取り込み失敗」通知の［✅ レジ締め完了（もう一度取り込む）］ボタン（2026-12-10・社長依頼）。
//   通知の出し方は ns-daily-import の lib/store-import-notice.js。ボタンの value = {"j":取込の名前,"s":店舗ID,"n":店名,"d":対象日,"c":チャンネルの鍵,"t":1(テスト投稿)}
//   押すと: 操作者の確認（その店舗の社員・店長／本部／社長／マスター）→ import_run_requests に再実行を 1 行積む
//   → Mac mini（lib/run-requests.js）が拾って「未取込の店舗だけ」取り込み、結果を同じスレッドへ返す。
//   ここは受付と振り分けだけ（取り込みの中身は持たない）。同じ取込の依頼が実行待ち・実行中なら重ねない（DB の一意制約）。
export const RERUN_ACTION = "import.rerun.register_closed";
/** このボタンから再実行してよい取込（ポータルの再実行と同じ「有効なジョブ」だけ。Mac mini 側も import_schedule で再確認する） */
export const RERUN_JOBS = ["dinii-payment-ns", "dinii-payment-nstyle"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type RerunValue = { job: string; storeId: string; store: string; date: string; channelKey: string; test: boolean };
/** ボタンの value を検査する。形が違えば null（何も実行しない） */
export function parseRerunValue(v: unknown): RerunValue | null {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return null;
  const job = String(o.j ?? ""), storeId = String(o.s ?? ""), date = String(o.d ?? ""), channelKey = String(o.c ?? ""), store = String(o.n ?? "").slice(0, 40);
  if (!RERUN_JOBS.includes(job) || !UUID.test(storeId) || !DATE.test(date) || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(channelKey)) return null;
  return { job, storeId, store, date, channelKey, test: o.t === 1 || o.t === true };
}

type Actor = { user_id: string; role: string; is_master: boolean; name: string };
/** 押してよい人: 本部（HQ）・社長（CEO）・マスター、または その店舗に所属する社員（SHAIN）・店長（TENCHO）。アルバイトは押せない */
export function canRerun(actor: Actor, belongsToStore: boolean): boolean {
  if (actor.is_master || ["CEO", "HQ"].includes(actor.role)) return true;
  return ["SHAIN", "TENCHO"].includes(actor.role) && belongsToStore;
}

type Deps = {
  text: (s: string) => Response;
  /** 本人だけに見える返事を、返せるまで待って送る（waitUntil の中で使う。Slack の 3 秒の外） */
  ephemeralLater: (msg: string, responseUrl?: string) => Promise<void>;
  /** 返事のあとも処理を続ける（Slack は 3 秒以内の応答が必要なため、確認・依頼の登録・スレッドへの返信はここで行う） */
  waitUntil: (p: Promise<unknown>) => void;
  sendSlack: (b: Record<string, unknown>) => Promise<unknown>;
};
// deno-lint-ignore no-explicit-any
type Ctx = { sb: any; payload: any; actor: Actor; value: unknown };

export function importRerunHandlers(d: Deps) {
  return {
    // 先に空の返事を返し（3 秒の制限）、確認・依頼の登録・案内はあとから行う。結果はスレッドと本人だけの返事で知らせる
    [RERUN_ACTION]: ({ sb, payload, actor, value }: Ctx): Promise<Response> => {
      d.waitUntil(handle(d, { sb, payload, actor, value }).catch((e) => d.ephemeralLater("処理に失敗しました。本部に連絡してください。" + String(e).slice(0, 80), payload.response_url)));
      return Promise.resolve(d.text(""));
    },
  };
}

async function handle(d: Deps, { sb, payload, actor, value }: Ctx): Promise<void> {
  const ru: string | undefined = payload.response_url;
  const v = parseRerunValue(value);
  if (!v) return d.ephemeralLater("このボタンは使えません（内容を読めません）。本部に連絡してください。", ru);
  if (v.test) return d.ephemeralLater("これはテスト投稿のボタンです。何も実行しません。", ru);
  // 所属の確認（本部・社長・マスターは確認不要）
  let belongs = false;
  if (!(actor.is_master || ["CEO", "HQ"].includes(actor.role))) {
    const { data } = await sb.from("user_stores").select("store_id").eq("user_id", actor.user_id).eq("store_id", v.storeId).maybeSingle();
    belongs = !!data;
  }
  if (!canRerun(actor, belongs)) return d.ephemeralLater("この店舗の社員・店長だけが押せます。", ru);
  const threadTs: string = String(payload.message?.thread_ts ?? payload.message?.ts ?? "");
  if (!threadTs) return d.ephemeralLater("スレッドを特定できませんでした。本部に連絡してください。", ru);
  const { error } = await sb.from("import_run_requests").insert({
    job: v.job, status: "pending", requested_by: actor.user_id,
    notify_ref: { channel_key: v.channelKey, thread_ts: threadTs, store: v.store, store_id: v.storeId, date: v.date, by: actor.user_id },
  });
  if (error) {
    if (String(error.code) === "23505") return d.ephemeralLater("すでに取り込みの依頼中です。数分待つと、このスレッドに結果をお知らせします。", ru);
    return d.ephemeralLater("依頼を出せませんでした。本部に連絡してください。", ru);
  }
  // 受け付けたことをスレッドへ
  await d.sendSlack({
    action: "send", channel_key: v.channelKey, thread_ts: threadTs, source: "slack-interact", event: "import_rerun_requested",
    text: `🔄 ${actor.name.replace(/[\s　]+/g, "")}さんがレジ締め完了を確認しました。もう一度取り込みます（数分かかります）。結果はこのスレッドにお知らせします。`,
  }).catch(() => {});
}
