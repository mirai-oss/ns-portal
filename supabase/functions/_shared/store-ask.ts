// Slack から店の iPad へ「お願い」を送る／お店の返事に［OK］［もう一度］で答える（2026-12-31 社長）。
//   「@アプリ お願い 本店 看板の電気をつけてください」→ 写真がいるかを選ぶカード → 押した人の名前で EF store-work の hq_send（権限の確認もそこ）
//   スイッチ app_settings.store_work_slack.requests が OFF のとき・店の名前で始まらないときは false を返し、今までの本部タスクの下書きに任せる
// deno-lint-ignore-file no-explicit-any
import { ensureChannelKey, stripBotMention } from "./hqtask-ai.ts";

const env = (k: string) => Deno.env.get(k) ?? "";
const flat = (s: string) => s.normalize("NFKC").replace(/[\s]+/g, "").replace(/ぇ/g, "え").toLowerCase();
const uuidOk = (v: any) => /^[0-9a-f-]{36}$/i.test(String(v ?? ""));
const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
type S = { id: string; name: string };
export type Ask = { hits: S[]; title: string } | null;

/** 「お願い 店 内容」だけを拾う。店の名前が無ければ null（本部タスクの依頼「お願い 田中さんに…」を横取りしない） */
export function parseAsk(msg: string, stores: S[]): Ask {
  const m = unesc(msg).trim().match(/^お願い(?:[\s　:：、,]+)([\s\S]+)$/); if (!m) return null;
  const w = m[1].trim().split(/[\s　:：、,]+/), real = stores.filter((s) => !/本部|本社/.test(s.name));
  for (const n of [2, 1]) { // 「鳥一代 本店」のように、名前の途中に空白があるときを先に見る
    if (w.length < n) continue;
    const k = flat(w.slice(0, n).join("")).replace(/店舗$/, ""); if (k.length < 2) continue;
    const same = real.filter((s) => flat(s.name) === k || flat(s.name) === k + "店"), hits = same.length ? same : real.filter((s) => flat(s.name).includes(k));
    if (!hits.length) continue;
    let rest = m[1].trim(); for (let i = 0; i < n; i++) rest = rest.replace(/^[^\s　:：、,]+[\s　:：、,]*/, "");
    return { hits, title: rest.replace(/\s+/g, " ").trim() };
  }
  return null;
}
export function askCard(store: S, title: string, sendId: string) {
  const v = JSON.stringify({ s: store.id, n: store.name, t: title, k: sendId }), b = (id: string, text: string, style?: string) => ({ type: "button", action_id: id, text: { type: "plain_text", text }, value: v, ...(style ? { style } : {}) });
  const text = `📣 ${store.name} の iPad に送ります\n「${esc(title)}」`;
  return { text, blocks: [{ type: "section", text: { type: "mrkdwn", text: `*${esc(store.name)}* の iPad に送ります\n「${esc(title)}」\n直したあとの写真を送ってもらいますか？` } }, { type: "actions", elements: [b("store.ask.photo", "写真ありで送る", "primary"), b("store.ask.nophoto", "写真なしで送る"), b("store.ask.cancel", "やめる")] }] };
}
async function post(fn: string, body: any): Promise<any> {
  const r = await fetch(`${env("SUPABASE_URL")}/functions/v1/${fn}`, { method: "POST", headers: { "Content-Type": "application/json", "x-notify-secret": env("NOTIFY_SLACK_SECRET"), apikey: env("SUPABASE_ANON_KEY") }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); return r.ok ? j : { ...j, error: j.error || "うまくいきませんでした" };
}

export async function handleStoreAsk(sb: any, body: any): Promise<boolean> {
  const ev = body.event ?? {}, msg = stripBotMention(String(ev.text ?? ""), body.authorizations?.[0]?.user_id ?? null);
  if (!/^お願い/.test(msg.trim())) return false;
  try {
    const { data: st } = await sb.from("app_settings").select("value").eq("key", "store_work_slack").maybeSingle(); if (st?.value?.requests !== true) return false;
    const { data: all } = await sb.from("stores").select("id,name"), a = parseAsk(msg, all ?? []); if (!a) return false;
    const { data: link } = await sb.from("user_slack").select("user_id").eq("slack_user_id", ev.user).maybeSingle();
    const { data: me } = link ? await sb.from("users").select("id,role,is_master,is_active").eq("id", link.user_id).maybeSingle() : { data: null };
    const dm = ev.channel_type === "im", key = dm ? (me?.id ? `user:${me.id}` : null) : await ensureChannelKey(sb, String(ev.channel ?? "")); if (!key) return false;
    const say = (text: string, blocks?: any) => post("notify-slack", { action: "send", channel_key: key, thread_ts: ev.thread_ts ?? ev.ts, text, ...(blocks ? { blocks } : {}), event: "store_ask", source: "ef:slack-events", dedupe_key: `store_ask:${body.event_id}` });
    if (!me?.is_active || !(me.is_master || ["CEO", "HQ"].includes(me.role))) { await say("お店へのお願いを送れるのは、本部と社長だけです。"); return true; }
    if (a.hits.length > 1) { await say(`どのお店か分かりませんでした。お店の名前をもう少し長く書いてください。\n${a.hits.map((h) => "・" + h.name).join("\n")}`); return true; }
    const s = a.hits[0], { data: on } = await sb.from("stw_stores").select("store_id").eq("store_id", s.id).maybeSingle();
    if (!on) { await say(`${s.name} は、まだ iPad の仕事が始まっていません。本部タスクにするときは、「お願い」を付けずに書いてください。`); return true; }
    if (!a.title || a.title.length > 120) { await say(a.title ? "内容は120文字までにしてください。" : "内容も書いてください。例：「お願い 本店 看板の電気をつけてください」"); return true; }
    const c = askCard(s, a.title, crypto.randomUUID()); await say(c.text, c.blocks); return true;
  } catch (e) { console.error("store ask", (e as Error)?.message); return false; }
}

type Deps = { json: (o: unknown) => Response; text: (s: string) => Response; openModal: (t: string, v: unknown, ru?: string) => Promise<Response>; waitUntil: (p: Promise<unknown>) => void; resolveActor: (sb: any, id: string) => Promise<{ user_id: string } | null>; updateView: (id: string, v: unknown) => Promise<void>; later: (m: string, ru?: string) => Promise<void> };
const win = (msg: string) => ({ type: "modal", title: { type: "plain_text", text: "もう一度お願いする" }, close: { type: "plain_text", text: "閉じる" }, blocks: [{ type: "section", text: { type: "plain_text", text: msg } }] });
const NOLINK = "あなたの Slack は、管理システムに紐づいていません。本部に連絡してください。";

/** 「store.」で始まるボタンと窓。3秒の決まりを守るため、先に返事をして後ろで動く。関係なければ null */
export async function storeInteract(sb: any, p: any, d: Deps): Promise<Response | null> {
  if (p.type === "view_submission" && p.view?.callback_id === "store.req.again.submit") {
    const note = String(p.view.state?.values?.note?.note?.value ?? "").trim(); let id = ""; try { id = JSON.parse(p.view.private_metadata).id; } catch { /* 下で弾く */ }
    if (!note || !uuidOk(id)) return d.json({ response_action: "errors", errors: { note: "どこを直してほしいかを書いてください" } });
    d.waitUntil((async () => {
      const a = await d.resolveActor(sb, String(p.user?.id ?? "")), r = a ? await post("store-work", { action: "hq_again", id, note, as_user: a.user_id }) : { error: NOLINK };
      await d.updateView(String(p.view.id), win(r.error ? "⚠️ " + r.error : "✅ お店の iPad に、もう一度出しました。閉じて大丈夫です。"));
    })().catch(() => d.updateView(String(p.view.id), win("⚠️ 送れませんでした。閉じて、もう一度押してください。"))));
    return d.json({ response_action: "update", view: win("送っています。少しだけお待ちください。") });
  }
  const act = p.type === "block_actions" ? String(p.actions?.[0]?.action_id ?? "") : ""; if (!act.startsWith("store.")) return null;
  let v: any = {}; try { v = JSON.parse(p.actions[0].value ?? "{}"); } catch { /* 下で弾く */ }
  const ru = p.response_url, swap = (text: string) => fetch(ru, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ replace_original: true, text }) }).then((r) => r.body?.cancel());
  if (act === "store.req.again") return !uuidOk(v.id) ? d.text("") : await d.openModal(p.trigger_id, { type: "modal", callback_id: "store.req.again.submit", private_metadata: JSON.stringify({ id: v.id }), title: { type: "plain_text", text: "もう一度お願いする" }, submit: { type: "plain_text", text: "送る" }, close: { type: "plain_text", text: "やめる" }, blocks: [{ type: "input", block_id: "note", label: { type: "plain_text", text: "どこを直してほしいですか" }, element: { type: "plain_text_input", action_id: "note", multiline: true, max_length: 200 } }] }, ru);
  d.waitUntil((async () => {
    if (act === "store.ask.cancel") return await swap("送るのをやめました。");
    const a = await d.resolveActor(sb, String(p.user?.id ?? "")); if (!a) return await d.later(NOLINK, ru);
    if (act === "store.req.ok") { const r = await post("store-work", { action: "hq_ok", id: v.id, as_user: a.user_id }); if (r.error) await d.later("⚠️ " + r.error, ru); return; } // 書き換えは store-work がする
    if (act !== "store.ask.photo" && act !== "store.ask.nophoto") return;
    const photo = act === "store.ask.photo", r = await post("store-work", { action: "hq_send", store_ids: [v.s], title: v.t, need_photo: photo, send_id: v.k, source: "slack", as_user: a.user_id });
    if (r.error) return await d.later("⚠️ " + r.error, ru);
    await swap(`✅ ${esc(String(v.n))} の iPad に送りました（${photo ? "写真あり" : "写真なし"}）\n「${esc(String(v.t))}」\nお店が返したら、送った人にアプリからメッセージが届きます。`);
  })().catch(() => d.later("⚠️ うまくいきませんでした。もう一度押してください。", ru)));
  return d.text("");
}
