// 店の iPad の仕事の Slack。決まり: 親は1行・詳細と写真はスレッド／終わったら新しく送らず同じ行を書き換える／体調の「問題あり」は出さない
// deno-lint-ignore-file no-explicit-any
import type { Sb } from "../_shared/gbp.ts";
import { businessDate } from "../floor-api/core.ts";
import { minuteOf, openLists } from "./core.ts";

export type Ev = { t: "fault" | "fault_status" | "reply" | "decided" | "temp" | "finish" | "sent"; id: string; list?: string; store?: string };
type Opt = { force?: boolean; mark?: string }; // 試すとき: スイッチに関係なく出し、頭に【テスト】を付ける
const E = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const J = (t: any) => new Date(new Date(t).getTime() + 9 * 36e5), hm = (t: any) => J(t).toISOString().slice(11, 16), md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`, day = (t: any) => J(t).toISOString().slice(0, 10);
const one = async (q: any): Promise<any> => { const r = await q; if (r.error) throw new Error("db " + r.error.code); return r.data; };
const sec = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } });

export async function send(body: Record<string, unknown>): Promise<any> {
  const s = Deno.env.get("NOTIFY_SLACK_SECRET"), k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try {
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-slack`, { method: "POST", headers: { "Content-Type": "application/json", ...(s ? { "x-notify-secret": s } : { Authorization: `Bearer ${k}` }) }, body: JSON.stringify({ source: "ef:store-work", ...body }) });
    return await r.json();
  } catch (_) { return { ok: false }; }
}
const linkOf = async (sb: Sb, path: any): Promise<string | null> => path ? (await sb.storage.from("store-work").createSignedUrl(path, 30 * 86400)).data?.signedUrl ?? null : null;
const img = (u: string | null, alt: string) => u ? [{ type: "image", image_url: u, alt_text: alt }] : [];
// 写真を Slack が読めないと、通知ごと断られる。そのときは写真なしで出す
async function sendPic(b: any): Promise<any> { const r = await send(b); return r?.ok || !b.blocks?.some((x: any) => x.type === "image") ? r : await send({ ...b, dedupe_key: undefined, blocks: b.blocks.filter((x: any) => x.type !== "image").concat(sec("（写真は管理システムの「お店へのお願い・記録」で見られます）")) }); }

async function post(sb: Sb, key: string, channel: string, text: string, detail: string, pics: any[], o: Opt): Promise<void> {
  if (o.mark) key = `test:${Date.now()}:${key}`.slice(0, 120); // 試した分のせいで、本物が「もう送った」にならないように
  if ((await one(sb.from("stw_slack").select("key").eq("key", key))).length) return;
  const r = await send({ action: "send", channel_key: channel, text: (o.mark ?? "") + text, event: "store_work", dedupe_key: "stw:" + key });
  if (!r?.ok) console.error("stw slack 送れない", key, channel, r?.error);
  if (!r?.ok || r.status === "duplicate") return;
  await one(sb.from("stw_slack").upsert({ key, notification_id: r.notification_id }).select("key"));
  await sendPic({ action: "send", channel_key: channel, thread_ts: r.ts, text: detail, blocks: [sec(detail), ...pics], event: "store_work_detail" });
}
async function edit(sb: Sb, key: string, text: string, note: string, o: Opt): Promise<void> {
  if (o.mark) return; // 試しでは、本物の行を書き換えない
  const s = (await one(sb.from("stw_slack").select("notification_id").eq("key", key)))[0]; if (!s) return;
  await send({ action: "update", notification_id: s.notification_id, text: (o.mark ?? "") + text });
  const d = note ? (await one(sb.from("notification_deliveries").select("channel_key,slack_ts").eq("id", s.notification_id)))[0] : null;
  if (d?.slack_ts) await send({ action: "send", channel_key: d.channel_key, thread_ts: d.slack_ts, text: note, event: "store_work_detail" });
}
export async function config(sb: Sb): Promise<any> { return (await one(sb.from("app_settings").select("value").eq("key", "store_work_slack")))[0]?.value ?? {}; }
const storeOf = async (sb: Sb, id: string) => { const r = (await one(sb.from("stw_stores").select("slack_key,stores(name)").eq("store_id", id)))[0]; return { ch: r?.slack_key as string | null, name: E(r?.stores?.name) }; };
const nameOf = async (sb: Sb, id: any) => id ? E((await one(sb.from("users").select("name").eq("id", id)))[0]?.name) : "";
async function mention(sb: Sb, store: string, hq: boolean): Promise<string> {
  const us = await one(sb.from("user_stores").select("user_id,users(role,is_active)").eq("store_id", store)), ids = us.filter((x: any) => x.users?.is_active && x.users.role === "TENCHO").map((x: any) => x.user_id);
  if (hq) ids.push(...(await one(sb.from("users").select("id").eq("role", "HQ").eq("is_active", true))).map((x: any) => x.id));
  return ids.length ? (await one(sb.from("user_slack").select("slack_user_id").in("user_id", [...new Set(ids)]))).map((x: any) => `<@${x.slack_user_id}>`).join(" ") : "";
}

const FM: any = { new: ["🔴", "受付"], arranging: ["🟡", "業者を手配中"], fixed: ["🟢", "修理済み"] };
const REQ = "id,store_id,title,need_photo,urgent,due_on,photo,status,reply_photo,reply_note,done_by,done_at,again_note,created_by";
export async function run(sb: Sb, evs: Ev[], o: Opt = {}): Promise<void> {
  if (!evs.length) return;
  const c = await config(sb);
  for (const e of evs) {
    const isReq = ["reply", "decided"].includes(e.t); if (!o.force && !(isReq ? c.requests : c.notices)) continue;
    try {
      if (e.t === "fault" || e.t === "fault_status") {
        const f = (await one(sb.from("stw_faults").select("*").eq("id", e.id)))[0], s = await storeOf(sb, f.store_id), head = `${FM[f.status][0]} 故障 ${FM[f.status][1]}｜${s.name}｜${E(f.place)}｜${md(day(f.at))}`;
        if (e.t === "fault_status") await edit(sb, "fault:" + f.id, head, `「${FM[f.status][1]}」になりました`, o);
        else { const m = f.stops && !o.mark ? await mention(sb, f.store_id, true) : ""; await post(sb, "fault:" + f.id, c.fault_key, head, `${m ? m + "\n" : ""}${f.stops ? "*営業に困っています*" : "営業はできます"}${f.memo ? `\nひとこと: ${E(f.memo)}` : ""}\n報告した人: ${await nameOf(sb, f.by_user)}　${hm(f.at)}`, img(await linkOf(sb, f.photo), "故障の写真"), o); }
      } else if (e.t === "temp") {
        const r = (await one(sb.from("stw_records").select("*,stw_items(note)").eq("id", e.id)))[0], s = await storeOf(sb, r.store_id); if (!s.ch) continue;
        await post(sb, "temp:" + r.id, s.ch, `⚠️ 温度 注意｜${s.name}｜${E(r.label)} ${Number(r.temp)}℃｜${md(r.work_date)}`, `基準: ${E(r.stw_items?.note)}\nしたこと: ${E(r.fix)}\n入れた人: ${await nameOf(sb, r.by_user)}　${hm(r.at)}`, [], o);
      } else if (e.t === "finish") {
        const l = (await one(sb.from("stw_lists").select("key,name").eq("id", e.list)))[0], x = (await one(sb.from("stw_closes").select("*").eq("store_id", e.store).eq("list_id", e.list).eq("work_date", e.id).is("undone_at", null)))[0]; if (!x) continue;
        const s = await storeOf(sb, e.store!), who = await nameOf(sb, x.by_user);
        await edit(sb, `late:${e.store}:${e.id}:${e.list}`, `✅ ${E(l.name)} 完了（遅れ）｜${s.name}｜${md(e.id)}`, `${hm(x.at)} に終わりました（${who}さん）`, o);
        if (l.key !== "clean" || !s.ch) continue;
        const rs = (await one(sb.from("stw_records").select("label,result,fix,photo,stw_items(list_id)").eq("store_id", e.store).eq("work_date", e.id).is("undone_at", null).order("at"))).filter((r: any) => r.stw_items?.list_id === e.list), sk = rs.filter((r: any) => r.result === "skip"), ps = rs.filter((r: any) => r.photo);
        const pics = (await Promise.all(ps.slice(0, 8).map(async (r: any) => img(await linkOf(sb, r.photo), r.label)))).flat();
        await post(sb, `clean:${e.store}:${e.id}`, s.ch, `✅ 清掃 完了｜${s.name}｜${md(e.id)}`, `写真 ${ps.length}枚\n終わりにした人: ${who}　${hm(x.at)}${sk.length ? `\nできなかった所: ${sk.map((r: any) => `${E(r.label)}（${E(r.fix)}）`).join("、")}` : ""}`, pics, o);
      } else {
        const r = (await one(sb.from("stw_requests").select(REQ).eq("id", e.id)))[0], s = await storeOf(sb, r.store_id);
        if (e.t === "sent") { // iPad に出るので、Slack は「今すぐ」だけ
          if (r.urgent && s.ch) await post(sb, "ask:" + r.id, s.ch, `📣 今すぐのお願い｜${s.name}｜${E(r.title)}`, `${o.mark ? "" : (await mention(sb, r.store_id, false)) + "\n"}お店の iPad の「本部からのお願い」から${r.need_photo ? "、直した写真を撮って" : ""}返してください。`, img(await linkOf(sb, r.photo), "本部の写真"), o);
        } else if (e.t === "reply") {
          const linked = (await one(sb.from("user_slack").select("user_id").eq("user_id", r.created_by))).length, head = `📣 お願いの返事｜${s.name}｜${E(r.title)}`, by = `${await nameOf(sb, r.done_by)}さん　${hm(r.done_at)}${r.reply_note ? `\n「${E(r.reply_note)}」` : ""}`, v = JSON.stringify({ id: r.id });
          const q = await sendPic({ action: "send", channel_key: linked ? `user:${r.created_by}` : c.hq_key, text: (o.mark ?? "") + head, event: "store_request_reply", blocks: [sec(`*${(o.mark ?? "") + head}*\n${by}`), ...img(await linkOf(sb, r.reply_photo), "お店が直した写真"), { type: "actions", elements: [{ type: "button", style: "primary", action_id: "store.req.ok", text: { type: "plain_text", text: "OK" }, value: v }, { type: "button", action_id: "store.req.again", text: { type: "plain_text", text: "もう一度お願いする" }, value: v }] }] });
          if (q?.ok && !o.mark) await one(sb.from("stw_slack").upsert({ key: "reply:" + r.id, notification_id: q.notification_id }).select("key"));
        } else await edit(sb, "reply:" + r.id, r.status === "ok" ? `✅ お願い 終わり｜${s.name}｜${E(r.title)}` : `↩️ もう一度お願いしました｜${s.name}｜${E(r.title)}\n${E(r.again_note)}`, "", o);
        if ((e.t === "reply" || e.t === "decided") && r.urgent) await edit(sb, "ask:" + r.id, `${r.status === "ok" ? "✅ お願い 終わり" : r.status === "done" ? "🔎 本部が確認中" : "📣 もう一度お願いします"}｜${s.name}｜${E(r.title)}`, "", o);
      }
    } catch (x) { console.error("stw slack", e.t, (x as Error)?.message); }
  }
}

// 10分おき。締切を1時間過ぎた仕事を店へ1回、9:30 に前の日の終わらなかった店を本部へ1通
export async function tick(sb: Sb, now = new Date(), o: Opt = {}): Promise<void> {
  const c = await config(sb); if (!o.force && !c.notices) return;
  const date = businessDate(now), min = minuteOf(now), y = new Date(Date.parse(date) - 864e5).toISOString().slice(0, 10);
  const stores = await one(sb.from("stw_stores").select("store_id,started_on,slack_key"));
  for (const s of stores) for (const l of await openLists(sb, s.store_id, date)) {
    if (!s.slack_key || l.due === null || min < l.due + 60 || min > l.due + 180) continue; // 3時間より後には出さない（途中で始めた日に、昔の分がまとめて飛ばないように）
    const n = await storeOf(sb, s.store_id); await post(sb, `late:${s.store_id}:${date}:${l.id}`, s.slack_key, `⚠️ ${E(l.name)} 未完了｜${n.name}｜${md(date)}`, `締切を1時間過ぎました。\n残り: ${l.left.length ? l.left.map(E).join("、") : "「終わりにする」が押されていません"}`, [], o);
  }
  if (min < 570 || min > 690) return;
  const ng: string[] = []; for (const s of stores) if (s.started_on <= y) { const xs = await openLists(sb, s.store_id, y); if (xs.length) ng.push(`・${(await storeOf(sb, s.store_id)).name}: ${xs.map((l) => `${E(l.name)}（残り${l.left.length}）`).join("、")}`); }
  if (ng.length) await post(sb, "morning:" + y, c.hq_key, `📋 昨日の仕事が終わらなかったお店 ${ng.length}店｜${md(y)}`, ng.join("\n"), [], o);
}
