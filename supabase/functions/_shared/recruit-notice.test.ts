// 採用管理の Slack 通知（親 1 件＋スレッド）のテスト。deno test supabase/functions/_shared/recruit-notice.test.ts
//   前半: 文面（DB にも Slack にも触らない）／後半: にせものの DB と送信で、親が 1 件だけになること・二重に書かないことを確かめる
//   ※ 氏名・電話・メールは、テスト用の作りもの
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  ASSIGNEE_ACTION, STATUS_ACTION, kindOf, parentTitle, HIRE_ACTION, INTERVIEW_ACTION, INTERVIEW_CANCEL_ACTION, LINE_ACTION, cardMessage, excerpt, handleEvent, prefLine, PREFS_MAX, THREAD_NOTE, historyLines, maskPII, messageLine, openLine, parentMessage, shouldOpen, snapOf, stateOf, uuidFrom, viewOf, waitingOf,
  type Applicant, type Cfg, type Db, type Msg, type Onboarding, type Refs,
} from "./recruit-notice.ts";

const A1 = "11111111-1111-4111-8111-111111111111", A2 = "22222222-2222-4222-8222-222222222222", M1 = "33333333-3333-4333-8333-333333333333";
const NOW = Date.parse("2026-11-16T03:00:00Z");   // 日本時間 11/16 12:00
const cfg: Cfg = { enabled: true, since: "2026-11-15T00:00:00Z", channelKey: "hr.saiyo", bodyChars: 200 };
const appl = (x: Partial<Applicant> = {}): Applicant => ({
  id: A1, name: "試験 太郎", source: "indeed", job_type: "ホールスタッフ", status: "new", store_id: "s1", assignee_id: null, user_id: null, applied_at: "2026-11-16T01:30:00Z",
  interview_at: null, interview_prefs: null, last_msg_at: null, last_msg_dir: null, handled_at: null, answers: { "求人": "ホールスタッフ" },
  ...({ phone: "090-0000-0000", email: "taro@example.com" } as Record<string, unknown>), ...x,
});
const view = (x: Partial<Applicant> = {}, c: { onboarding?: Onboarding | null; onboardingLink?: string | null } = {}) =>
  viewOf(appl(x), { storeName: "テスト本店", names: { u1: "担当 花子", u2: "店長 次郎" }, now: NOW, ...c });
const btnsAll = (blocks: unknown[]) => (blocks as any[]).filter((b) => b.type === "actions").flatMap((b) => b.elements.map((e: any) => e.text.text));
const btns = (blocks: unknown[]) => btnsAll(blocks).filter((t: string) => t !== "LINE 案内文");   // 2026-11-20 追加のボタンは、専用のテストで見る
const body = (blocks: unknown[]) => (blocks as any[]).filter((b) => b.type === "section").map((b) => b.text.text).join("\n");

// ---- 文面 ----
Deno.test("親メッセージは 1 行。氏名・応募店舗と、短い状態だけ", () => {
  assertEquals(parentMessage(view()).text, "👤 採用管理｜試験 太郎｜テスト本店");
  assertEquals(parentMessage(view({ status: "contacted" })).text, "👤 採用管理｜試験 太郎｜テスト本店｜面接調整中");
  assertEquals(parentMessage(view({ status: "interview_set", interview_at: "2026-11-20T05:00:00Z" })).text, "👤 採用管理｜試験 太郎｜テスト本店｜面接確定");
  assertEquals(parentMessage(view({ status: "hired" })).text, "👤 採用管理｜試験 太郎｜テスト本店｜採用決定");
  assertEquals(parentMessage(view({ status: "hired", user_id: "x1" }, { onboarding: { id: "w1", user_id: "x1" } })).text, "👤 採用管理｜試験 太郎｜テスト本店｜採用決定・入社登録へ移行済み");
  assertEquals(parentMessage(view({ status: "declined" })).text, "👤 採用管理｜試験 太郎｜テスト本店｜辞退");
  assertEquals(parentMessage(view({ store_id: null }, {})).text.split("｜")[1], "試験 太郎");
  assertEquals(btns(parentMessage(view()).blocks), []);   // リンクが取れなければボタンなし
  assertEquals(btns(parentMessage(view(), { permalink: "https://x.slack.com/archives/C1/p1" }).blocks), ["詳細を確認"]);
});

Deno.test("未対応のとき、親に未対応と担当者が出る。返信するか対応済みにすると消える", () => {
  const w = { status: "contacted", last_msg_dir: "in", last_msg_at: "2026-11-16T02:00:00Z" };
  assertEquals(parentMessage(view({ ...w, assignee_id: "u1" })).text, "👤 採用管理｜試験 太郎｜テスト本店｜面接調整中｜🔴未対応（担当 担当 花子）");
  assert(parentMessage(view(w)).text.endsWith("🔴未対応（担当 未定）"));
  assertEquals(waitingOf(appl({ ...w, handled_at: "2026-11-16T02:30:00Z" })), false);          // 対応済み
  assertEquals(waitingOf(appl({ ...w, handled_at: "2026-11-16T01:00:00Z" })), true);           // 対応済みのあとに、また届いた
  assertEquals(waitingOf(appl({ ...w, last_msg_dir: "out" })), false);                          // こちらから返信した
  assertEquals(waitingOf(appl({ ...w, status: "rejected" })), false);                           // 選考が終わっている
  assert(parentMessage(view({ status: "interview_set", interview_at: "2026-11-15T00:00:00Z" })).text.includes("🔴面接結果の入力待ち"));
});

Deno.test("状態の言葉: 管理画面のステータスから決まる", () => {
  assertEquals(stateOf(appl(), false), { label: null, code: "todo", done: false });
  assertEquals(stateOf(appl({ interview_prefs: [{ d: "2026-11-20" }] }), false).label, "面接調整中");
  assertEquals(stateOf(appl({ status: "interviewed" }), false).label, "面接済み・結果待ち");
  assertEquals(stateOf(appl({ status: "noshow" }), false), { label: "連絡なし", code: "done", done: true });
  assertEquals(stateOf(appl({ status: "rejected" }), false).label, "不採用");
});

Deno.test("カード: 概要と状態と担当。押せるのはリンクだけ。電話・メール・回答は出さない", () => {
  const c = cardMessage(view({ status: "interview_set", interview_at: "2026-11-20T05:00:00Z", interview_mode: "onsite", interview_place: "テスト本店", assignee_id: "u1" }));
  const t = body(c.blocks);
  assert(t.includes("状態：面接確定") && t.includes("応募店舗：テスト本店") && t.includes("応募媒体：Indeed（ホールスタッフ）") && t.includes("応募日時：11/16 10:30"));
  assert(t.includes("面接：11/20（金）14:00・対面（テスト本店）") && t.includes("担当：担当 花子"));
  assertEquals(btns(c.blocks), ["管理画面で開く"]);
  const url = (c.blocks as any[]).find((b) => b.type === "actions").elements[0].url;
  assertEquals(url, `https://mirai-oss.github.io/nippo/?a=${A1}`);
  const all = JSON.stringify(c) + JSON.stringify(parentMessage(view()));
  assert(!all.includes("090") && !all.includes("example.com"), "電話・メールが入っていない");
  // 入社登録へ進んだあと: 「移行済み」と、入社登録のスレッド・従業員ページへのリンク
  const h = cardMessage(view({ status: "hired", user_id: "x1" }, { onboarding: { id: "w1", user_id: "x1" }, onboardingLink: "https://x.slack.com/archives/C2/p2" }));
  assert(body(h.blocks).includes("入社登録へ移行済み"));
  assertEquals(btns(h.blocks), ["管理画面で開く", "入社登録のスレッド", "従業員ページ"]);
});

Deno.test("メッセージ本文: 電話・メールらしい文字列を伏せ、長さを切り、Slack の記法を無効にする", () => {
  assertEquals(maskPII("電話は090-1234-5678です"), "電話は（電話番号）です");
  assertEquals(maskPII("０９０１２３４５６７８ か 03 1234 5678 へ"), "（電話番号） か （電話番号） へ");
  assertEquals(maskPII("+81 90 1234 5678"), "（電話番号）");
  assertEquals(maskPII("（03）1234－5678 または 090ー1234ー5678。メールで連絡ください"), "（電話番号） または （電話番号）。メールで連絡ください");   // 全角の区切り。カタカナの「ー」は変えない
  assertEquals(maskPII("連絡先 taro.yamada+1@example.co.jp まで"), "連絡先 （メールアドレス） まで");
  assertEquals(maskPII("11/20 14:00 と 2026-11-21 10:00-12:30 なら行けます"), "11/20 14:00 と 2026-11-21 10:00-12:30 なら行けます");   // 日時は伏せない
  assertEquals(excerpt("<!channel> こんにちは\n\nよろしく & お願いします"), "&lt;!channel&gt; こんにちは よろしく &amp; お願いします");
  const long = excerpt("あ".repeat(300), 200);
  assert(long.startsWith("あ".repeat(200) + "…") && !long.includes("あ".repeat(201)));
  assertEquals(excerpt("秘密", 0), "（本文は管理画面で確認してください）");
  const m: Msg = { id: M1, channel: "line", direction: "in", body: "明日の面接ですが 09012345678 に電話ください", sent_at: "2026-11-16T02:00:00Z" };
  assertEquals(messageLine(m, { bodyChars: 200 }), "💬 応募者から（LINE・11/16 11:00）\n> 明日の面接ですが （電話番号） に電話ください");
  assert(messageLine({ ...m, direction: "out" }, { bodyChars: 200, staffName: "担当 花子" }).startsWith("↩️ こちらから（LINE・担当 花子・11/16 11:00）"));
});

Deno.test("履歴: 前回から変わったところだけ。対応が要る出来事だけメンションする", () => {
  const prev = snapOf(view());
  assertEquals(historyLines(prev, view()), []);   // 変わっていなければ何も書かない
  const k = (x: Partial<Applicant>, c = {}) => historyLines(prev, view(x, c)).map((l) => `${l.kind}${l.mention ? "@" : ""}`);
  assertEquals(k({ status: "contacted" }), ["status"]);
  assertEquals(k({ status: "interview_set", interview_at: "2026-11-20T05:00:00Z" }), ["interview", "status"]);
  assertEquals(k({ interview_prefs: [{ d: 1 }, { d: 2 }] }), ["prefs@"]);
  assertEquals(k({ form_received_at: "2026-11-16T02:00:00Z" }), ["form@"]);
  assertEquals(k({ answers: { "求人": "キッチン" } }), ["reapply@"]);
  assertEquals(k({ assignee_id: "u1" }), ["assignee"]);
  assertEquals(k({ assignee_id: "u1", last_msg_dir: "in", last_msg_at: "2026-11-16T02:00:00Z" }), ["assignee@"]);   // 未対応のまま担当が替わった
  assertEquals(k({ status: "hired", user_id: "x1" }, { onboarding: { id: "w1" } }), ["status", "moved"]);
  assertEquals(k({ status: "declined", exit_reason: "declined_before_interview", exit_stage: "before_interview" }), ["status", "exit"]);
  const hired = historyLines(prev, view({ status: "hired", last_actor_id: "u2" }))[0].text;
  assert(hired.startsWith("🎉 採用が決まりました（操作: 店長 次郎）"));
  const iv = historyLines(prev, view({ interview_at: "2026-11-20T05:00:00Z", interview_mode: "online" }))[0].text;
  assertEquals(iv, "📅 面接の日程が決まりました：11/20（金）14:00・オンライン");
  const od = historyLines(snapOf(view({ status: "interview_set", interview_at: "2026-11-15T20:00:00Z" })), viewOf(appl({ status: "interview_set", interview_at: "2026-11-15T20:00:00Z" }), { storeName: "テスト本店", now: NOW + 24 * 3600e3 }));
  assertEquals(od.map((l) => `${l.kind}${l.mention ? "@" : ""}`), ["overdue@"]);
});

Deno.test("親を作る条件: 切り替え後の応募は作る。前からいる応募者は、動きがあったときだけ", () => {
  assertEquals(shouldOpen(appl(), cfg, NOW), true);
  assertEquals(shouldOpen(appl({ source: "csv" }), cfg, NOW), false);                                         // CSV の取り込みでは作らない
  const old = { applied_at: "2026-10-01T00:00:00Z" };
  assertEquals(shouldOpen(appl({ ...old, status: "rejected" }), cfg, NOW), false);                           // 昔の応募者の整理では作らない
  assertEquals(shouldOpen(appl({ ...old, status: "contacted", last_msg_dir: "in", last_msg_at: "2026-11-16T02:00:00Z" }), cfg, NOW), true);
  assertEquals(shouldOpen(appl({ ...old, status: "interview_set", interview_at: "2026-11-20T05:00:00Z" }), cfg, NOW), true);
  assertEquals(shouldOpen(appl({ ...old, status: "hired", hired_at: "2026-11-16T00:00:00Z" }), cfg, NOW), true);
  assertEquals(shouldOpen(appl(), { ...cfg, since: null }, NOW), false);
  assert(openLine(view(), true).startsWith("📥 応募受付｜Indeed｜11/16 10:30"));
  assert(openLine(view(old), false).startsWith("🗂 このスレッドで管理を始めます"));
});

Deno.test("台帳の番号は、鍵から決まる（やり直しても同じ）", async () => {
  const a = await uuidFrom(`recruit:parent:${A1}`);
  assertEquals(a, await uuidFrom(`recruit:parent:${A1}`));
  assert(a !== await uuidFrom(`recruit:card:${A1}`) && /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(a));
});

// ---- 読んで・送る処理（にせものの DB と送信） ----
type World = {
  cfg: Cfg; applicants: Record<string, Applicant>; cases: Record<string, Refs>; msgs: Msg[]; onb: Record<string, Onboarding>;
  locked: Record<string, string>; dirty: Record<string, boolean>; claimAllowed: boolean; failSend: (b: Record<string, unknown>) => boolean;
  sent: Record<string, unknown>[]; ledger: Record<string, { ts: string; text: unknown }>; n: number; mentionCalls: unknown[]; mergeCalls: string[][];
  route?: (storeId: string | null) => string | null;   // 開くときの送り先（本物は SQL の slack_channel_for）
  explicit?: (storeId: string) => string | null;       // 作り直しを決める送り先（本物は SQL の slack_channel_route_explicit）。指定が無ければ route と同じ
};
function world(x: Partial<World> = {}): World {
  return { cfg: { ...cfg }, applicants: { [A1]: appl() }, cases: {}, msgs: [], onb: {}, locked: {}, dirty: {}, claimAllowed: true, failSend: () => false, sent: [], ledger: {}, n: 0, mentionCalls: [], mergeCalls: [], ...x };
}
function fake(w: World) {
  const db: Db = {
    settings: () => Promise.resolve(w.cfg),
    ...(w.route ? { channelFor: (_b: string, s: string | null) => Promise.resolve(w.route!(s)), channelMove: (_b: string, s: string) => Promise.resolve((w.explicit ?? w.route!)(s)) } : {}),
    applicant: (id) => Promise.resolve(w.applicants[id] ? { ...w.applicants[id] } : null),
    caseOf: (id) => Promise.resolve(w.cases[id] ? { refs: JSON.parse(JSON.stringify(w.cases[id])) } : null),
    lock: (id, token) => { if (w.locked[id] && w.locked[id] !== token) { w.dirty[id] = true; return Promise.resolve(false); } w.cases[id] ??= {}; w.locked[id] = token; w.dirty[id] = false; return Promise.resolve(true); },
    unlock: (id, token) => { if (w.locked[id] !== token) return Promise.resolve(false); if (w.dirty[id]) { w.dirty[id] = false; return Promise.resolve(true); } delete w.locked[id]; return Promise.resolve(false); },
    claim: (id) => { const c = (w.cases[id] ??= {}) as Refs & { claim_at?: string }; if (!w.claimAllowed || c.ts || c.claim_at) return Promise.resolve(false); c.claim_at = "now"; return Promise.resolve(true); },
    // 統合の付け替え（本物は SQL の recruit_notice_merge）: 消える側の応募者がもういないときだけ、控えを残る側へ寄せる
    merge: (keep, merged) => {
      w.mergeCalls.push([keep, merged]);
      const m = w.cases[merged];
      if (w.applicants[merged] || !w.applicants[keep] || !m?.ts || m.merged_into) return Promise.resolve(false);
      if (!w.cases[keep]?.ts) { const { tombstone: _t, ...rest } = m; w.cases[keep] = { ...rest, merged_from: [...(m.merged_from ?? []), { id: merged, mode: "moved" }] }; delete w.cases[merged]; }
      else { delete m.tombstone; m.merged_into = keep; w.cases[keep].merged_from = [...(w.cases[keep].merged_from ?? []), { id: merged, mode: "closed" }]; }
      return Promise.resolve(true);
    },
    saveCase: (id, patch) => { w.cases[id] = { ...(w.cases[id] ?? {}), ...((patch.slack_refs ?? {}) as Refs) }; return Promise.resolve(null); },
    names: (ids) => Promise.resolve(Object.fromEntries(ids.map((i) => [i, i === "u1" ? "担当 花子" : "店長 次郎"]))),
    storeName: () => Promise.resolve("テスト本店"),
    onboarding: (id) => Promise.resolve(w.onb[id] ?? null),
    messages: (id, since, extra) => Promise.resolve(w.msgs.filter((m) => (m as any).applicant_id === id && (String(m.sent_at) >= since || m.id === extra))),
    delivered: (keys) => Promise.resolve(new Set(keys.filter((k) => w.ledger[k]))),
    mentions: (scene, store, asg) => { w.mentionCalls.push([scene, store, asg]); return Promise.resolve(scene === "assignee" ? ["U0ASSIGN1"] : scene === "open" ? ["U0TENCHO1"] : []); },
    permalink: (ch, ts) => Promise.resolve(`https://x.slack.com/archives/${ch}/p${ts.replace(".", "")}`),
  };
  // notify-slack のにせもの: 同じ重複防止の鍵は二度送らない（送信済みの ts を返す）
  const notify = (b: Record<string, unknown>) => {
    if (w.failSend(b)) return Promise.resolve({ ok: false, error: "not_in_channel" });
    if (b.action === "update") { w.sent.push(b); return Promise.resolve({ ok: true, notification_id: String(b.notification_id) }); }
    const k = String(b.dedupe_key ?? "");
    if (k && w.ledger[k]) return Promise.resolve({ ok: true, notification_id: String(b.notification_id), ts: w.ledger[k].ts, slack_channel_id: "C0TEST", status: "duplicate" });
    const ts = `1700000000.${String(++w.n).padStart(6, "0")}`;
    if (k) w.ledger[k] = { ts, text: b.text };
    w.sent.push(b);
    return Promise.resolve({ ok: true, notification_id: String(b.notification_id), ts, slack_channel_id: "C0TEST", status: "sent" });
  };
  return { db, notify };
}
const parents = (w: World) => w.sent.filter((b) => b.action === "send" && !b.thread_ts);
const threadTexts = (w: World) => w.sent.filter((b) => b.action === "send" && b.thread_ts).map((b) => String(b.text));
const lastParentText = (w: World) => { const id = parents(w)[0]?.notification_id; const u = w.sent.filter((b) => b.notification_id === id); return String(u[u.length - 1]?.text); };
const run = (w: World, id = A1, o: { kind?: string; ref?: string } = {}) => { const f = fake(w); return handleEvent(f.db, f.notify, id, { ...o, now: NOW }); };

Deno.test("スイッチが切れているあいだは、何もしない", async () => {
  const w = world({ cfg: { ...cfg, enabled: false } });
  assertEquals(await run(w), { ok: true, skipped: "disabled" });
  const w2 = world({ cfg: { ...cfg, since: null } });
  assertEquals((await run(w2)).skipped, "disabled");
  assertEquals([w.sent.length, w2.sent.length, Object.keys(w.cases).length], [0, 0, 0]);
});

Deno.test("新しい応募: 親 1 件 → スレッドにカード → 応募受付の行。もう一度呼んでも、親は増えず、何も書かない", async () => {
  const w = world();
  const r = await run(w, A1, { kind: "created" });
  assertEquals([r.ok, r.opened], [true, true]);
  assertEquals(parents(w).length, 1);
  assertEquals([parents(w)[0].channel_key, parents(w)[0].dedupe_key, parents(w)[0].text], ["hr.saiyo", `recruit:parent:${A1}`, "👤 採用管理｜試験 太郎｜テスト本店"]);
  const th = w.sent.filter((b) => b.action === "send" && b.thread_ts);
  assertEquals(th.map((b) => b.event), ["recruit_card", "recruit_open"]);
  assert(String(th[1].text).startsWith("<@U0TENCHO1>　📥 応募受付｜Indeed"), "担当者がいないので、応募店舗の担当へ");
  assertEquals(w.mentionCalls[0], ["open", "s1", null]);
  assert(w.cases[A1].ts && w.cases[A1].parent && w.cases[A1].card && w.cases[A1].snap, "控えに親の ts と台帳の番号が残る");
  // 親に「詳細を確認」が付く（スレッドの 1 通目へのリンク）
  const upd = w.sent.filter((b) => b.action === "update" && b.notification_id === w.cases[A1].parent);
  assertEquals(btns(upd[upd.length - 1].blocks as unknown[]), ["詳細を確認"]);
  // 同じ出来事がもう一度届いた／やり直した
  const before = w.sent.length;
  const r2 = await run(w, A1, { kind: "created" });
  assertEquals([r2.ok, r2.opened, r2.replies, r2.updated, w.sent.length - before, parents(w).length], [true, false, 0, 0, 0, 1]);
  assert(!JSON.stringify(w.sent).includes("090") && !JSON.stringify(w.sent).includes("example.com") && !JSON.stringify(w.cases).includes("example.com"), "電話・メールは、どの送信にも控えにも入っていない");
});

Deno.test("親を作る権利が取れなかった実行は、親を投稿しない", async () => {
  const w = world({ claimAllowed: false });
  const r = await run(w);
  assertEquals([r.ok, r.pending, w.sent.length], [true, "claimed_by_other", 0]);
});

Deno.test("同じ応募者を別の実行が処理中なら、やり直しの印だけ付けて終わる（処理中の実行がもう一周する）", async () => {
  const w = world({ locked: { [A1]: "other" } });
  assertEquals(await run(w), { ok: true, queued: true });
  assertEquals([w.sent.length, w.dirty[A1]], [0, true]);
});

Deno.test("親の送信に失敗 → 控えに ts を残さない。やり直しは同じ台帳の番号・同じ鍵で送る（親は 1 件）", async () => {
  const w = world({ failSend: (b) => b.action === "send" && !b.thread_ts });
  const r = await run(w);
  assertEquals([r.ok, w.cases[A1].ts, parents(w).length], [false, undefined, 0]);
  w.failSend = () => false; delete (w.cases[A1] as any).claim_at;   // 時間がたって、権利を取り直せるようになった
  const r2 = await run(w);
  assertEquals([r2.ok, r2.opened, parents(w).length], [true, true, 1]);
  assertEquals(parents(w)[0].notification_id, await uuidFrom(`recruit:parent:${A1}`));
});

Deno.test("親は出たがカードで止まった → やり直しでは、親は送信済みと分かり、カードから続ける（親は増えない）", async () => {
  const w = world({ failSend: (b) => b.event === "recruit_card" });
  assertEquals((await run(w)).ok, false);
  assertEquals([parents(w).length, w.cases[A1].ts], [1, undefined]);
  w.failSend = () => false; delete (w.cases[A1] as any).claim_at;
  const r2 = await run(w);
  assertEquals([r2.ok, parents(w).length, w.cases[A1].ts], [true, 1, w.ledger[`recruit:parent:${A1}`].ts]);
});

Deno.test("応募者からのメッセージ: スレッドに返信（本文は伏せて切る）・担当者にメンション・親に未対応。二度目は書かない", async () => {
  const w = world();
  await run(w, A1, { kind: "created" });
  w.applicants[A1] = appl({ status: "contacted", assignee_id: "u1", last_msg_dir: "in", last_msg_at: "2026-11-16T02:00:00Z" });
  w.msgs.push({ id: M1, channel: "line", direction: "in", body: "taro@example.com に資料をください。電話は 090-1234-5678 です", sent_at: "2026-11-16T02:00:00Z", ...({ applicant_id: A1 } as object) });
  const r = await run(w, A1, { kind: "message", ref: M1 });
  assertEquals(r.ok, true);
  const t = threadTexts(w);
  const msg = t.find((x) => x.includes("💬 応募者から"))!;
  assert(msg.startsWith("<@U0ASSIGN1>　💬 応募者から（LINE・11/16 11:00）"), "担当者がいるので担当者へ");
  assert(msg.includes("（メールアドレス） に資料をください。電話は （電話番号） です") && !msg.includes("090") && !msg.includes("example.com"));
  assertEquals(lastParentText(w), "👤 採用管理｜試験 太郎｜テスト本店｜面接調整中｜🔴未対応（担当 担当 花子）");
  assert(t.some((x) => x.startsWith("🔄 状態：新規 → 連絡済み")) && t.some((x) => x.startsWith("👤 担当：未定 → 担当 花子")), "メンションは、応募者からのメッセージの 1 通だけ");
  assertEquals(t.filter((x) => x.includes("<@")).length, 2);   // 応募受付（店舗の担当）と、このメッセージ（担当者）
  const before = w.sent.length;
  await run(w, A1, { kind: "message", ref: M1 });   // Webhook の重複受信
  assertEquals(w.sent.length, before);
  // こちらから返信 → 未対応が消える。返信の記録はメンションなし
  w.applicants[A1] = { ...w.applicants[A1], last_msg_dir: "out", last_msg_at: "2026-11-16T02:30:00Z" };
  w.msgs.push({ id: A2, channel: "line", direction: "out", body: "承知しました", sent_at: "2026-11-16T02:30:00Z", sent_by: "u1", ...({ applicant_id: A1 } as object) });
  await run(w, A1, { kind: "message", ref: A2 });
  assertEquals(lastParentText(w), "👤 採用管理｜試験 太郎｜テスト本店｜面接調整中");
  assert(threadTexts(w).some((x) => x.startsWith("↩️ こちらから（LINE・担当 花子・11/16 11:30）")));
  assertEquals(parents(w).length, 1);
});

Deno.test("採用 → 入社登録へ移行: 親の状態が変わり、スレッドに 1 回だけ「移行済み」とリンクが出る", async () => {
  const w = world();
  await run(w);
  w.applicants[A1] = appl({ status: "hired", hired_at: "2026-11-16T02:00:00Z" });
  await run(w, A1, { kind: "updated" });
  assertEquals(lastParentText(w), "👤 採用管理｜試験 太郎｜テスト本店｜採用決定");
  w.applicants[A1] = appl({ status: "hired", hired_at: "2026-11-16T02:00:00Z", user_id: "x1" });
  w.onb[A1] = { id: "w1", status: "registering", user_id: "x1", slack_channel_id: "C0JINJI", slack_parent_ts: "1700000001.000100" };
  await run(w, A1, { kind: "onboarding" });
  await run(w, A1, { kind: "onboarding" });
  assertEquals(lastParentText(w), "👤 採用管理｜試験 太郎｜テスト本店｜採用決定・入社登録へ移行済み");
  const moved = threadTexts(w).filter((x) => x.includes("入社登録へ移行済み"));
  assertEquals(moved.length, 1);
  assert(moved[0].includes("<https://x.slack.com/archives/C0JINJI/p1700000001000100|入社登録のスレッドを開く>"));
  assertEquals(parents(w).length, 1);
});

Deno.test("前からいる応募者の小さな変更では、親も控えも作らない", async () => {
  const w = world({ applicants: { [A1]: appl({ applied_at: "2026-10-01T00:00:00Z", status: "rejected" }) } });
  assertEquals(await run(w, A1, { kind: "updated" }), { ok: true, skipped: "not_opened" });
  assertEquals([w.sent.length, Object.keys(w.cases).length], [0, 0]);
});

Deno.test("統合（両方に親がある）: 残る側のスレッドにお知らせ、消える側は「統合済み」で閉じてリンクを出す", async () => {
  const w = world({ applicants: { [A1]: appl(), [A2]: appl({ id: A2, name: "試験 太郎", source: "form" }) } });
  await run(w, A1); await run(w, A2);
  assertEquals(parents(w).length, 2);
  // 管理画面の「まとめる」（merge_applicants）: 消える側の応募者の行が無くなる。削除の知らせが先に届くこともある
  delete w.applicants[A2];
  await run(w, A2, { kind: "deleted" });
  assertEquals(w.cases[A2].tombstone, true);
  const r = await run(w, A1, { kind: "merged", ref: A2 });   // ここで、消える側の控えを閉じて、残る側に印を付ける（recruit_notice_merge）
  assertEquals([r.ok, w.mergeCalls], [true, [[A1, A2]]]);
  assert(threadTexts(w).some((x) => x.startsWith("🔀 同じ方の別の応募を、この応募にまとめました") && x.includes("統合前のスレッド")));
  const mp = w.sent.filter((b) => b.action === "update" && b.notification_id === w.cases[A2].parent).pop()!;
  assertEquals(mp.text, "👤 採用管理｜試験 太郎｜テスト本店｜統合済み");
  assertEquals(btns(mp.blocks as unknown[]), ["統合先のスレッド"]);
  assertEquals([w.cases[A2].tombstone, w.cases[A2].merged_shown, w.cases[A2].merged_into, w.cases[A1].merged_done], [true, true, A1, [A2]]);
  const before = w.sent.length;
  await run(w, A1, { kind: "merged", ref: A2 }); await run(w, A2, { kind: "deleted" });
  assertEquals([w.sent.length, parents(w).length], [before, 2]);   // 二度は書かない・親は増えない
});

Deno.test("統合（残る側に親が無い）: 控えが残る側に付け替わり、同じ親をそのまま使う（新しい親は作らない）", async () => {
  const w = world({ applicants: { [A2]: appl({ id: A2, source: "form" }) } });
  await run(w, A2);
  // 残る側は、前からいる応募者（スレッドなし）。消える側の行が無くなったあとで、統合の知らせが届く → 控えの ref_id が残る側へ付け替わる
  w.applicants = { [A1]: appl({ status: "contacted", applied_at: "2026-10-01T00:00:00Z" }) };
  const r = await run(w, A1, { kind: "merged", ref: A2 });
  assertEquals([!!w.cases[A1]?.ts, w.cases[A2]], [true, undefined]);
  assertEquals([r.ok, r.opened, parents(w).length], [true, false, 1]);
  assertEquals(lastParentText(w), "👤 採用管理｜試験 太郎｜テスト本店｜面接調整中");
  assert(!threadTexts(w).some((x) => x.startsWith("🔄 状態")), "付け替えの直後は、別の応募の状態と比べた行を書かない");
  assert(threadTexts(w).some((x) => x.startsWith("🔀 同じ方の別の応募を")));
});

Deno.test("やり取りを 1 通だけ別の応募者へ付け替えた（元の応募者はまだいる）ときは、統合として扱わない", async () => {
  const w = world({ applicants: { [A1]: appl(), [A2]: appl({ id: A2, source: "form" }) } });
  await run(w, A1); await run(w, A2);
  const before = w.sent.length;
  await run(w, A1, { kind: "merged", ref: A2 });
  assertEquals([w.sent.length, w.cases[A2].merged_into, w.cases[A1].merged_from], [before, undefined, undefined]);
});

Deno.test("削除: 親とカードを「削除済み」にして閉じる（親は消さない）。親が無ければ何もしない", async () => {
  const w = world();
  await run(w);
  delete w.applicants[A1];
  const r = await run(w, A1, { kind: "deleted" });
  assertEquals(r.ok, true);
  assertEquals(lastParentText(w), "👤 採用管理｜試験 太郎｜テスト本店｜削除済み");
  assertEquals(w.cases[A1].tombstone, true);
  const w2 = world({ applicants: {} });
  assertEquals(await run(w2, A1, { kind: "deleted" }), { ok: true, skipped: "gone" });
});

Deno.test("スレッドへの返信に失敗したら、前回の状態を進めない → 次の実行で同じ行をもう一度出す（出せた行は二重にならない）", async () => {
  const w = world();
  await run(w);
  w.applicants[A1] = appl({ status: "contacted", assignee_id: "u1" });
  w.failSend = (b) => b.event === "recruit_assignee";
  const r = await run(w, A1, { kind: "updated" });
  assertEquals([r.ok, r.incomplete, w.cases[A1].retry], [false, true, true]);
  assertEquals(w.cases[A1].snap?.status, "new");
  w.failSend = () => false;
  const r2 = await run(w, A1, { kind: "sweep" });
  assertEquals([r2.ok, w.cases[A1].retry, w.cases[A1].snap?.status], [true, false, "contacted"]);
  const t = threadTexts(w);
  assertEquals([t.filter((x) => x.startsWith("🔄 状態")).length, t.filter((x) => x.startsWith("👤 担当")).length], [1, 1]);
});

// ---- 2026-11-26 カードに足した表示: 面接の希望日時・希望の形式・LINE と連携しているか・スレッドの注意書き ----
Deno.test("希望日時 1 件の文字: 実際の形（exact / range / any）に合わせる。読めない形は出さない", () => {
  assertEquals(prefLine({ mode: "exact", date: "2026-11-20", from: "14:00" }), "11/20（金）14:00");
  assertEquals(prefLine({ mode: "range", date: "2026-11-21", from: "09:30", to: "12:00" }), "11/21（土）9:30〜12:00");
  assertEquals(prefLine({ mode: "range", date: "2026-11-21", from: "18:00" }), "11/21（土）18:00");          // 終わりが無ければ、始まりだけ
  assertEquals(prefLine({ mode: "exact", date: "2026-11-20" }), "11/20（金）");                              // 時刻が無ければ、日付だけ
  assertEquals(prefLine({ mode: "any" }), "いつでも");
  assertEquals(prefLine({ mode: "any", note: "平日の夜なら" }), "いつでも（平日の夜なら）");
  assertEquals(prefLine({ mode: "any", note: "090-1234-5678 に電話ください <!channel>" }), "いつでも（（電話番号） に電話ください !channel）");   // 自由に書いた文字: 電話を伏せ、記法になる文字を除く
  for (const bad of [null, "x", {}, { d: "2026-11-20" }, { mode: "exact", date: "2026-13-40", from: "10:00" }, { mode: "exact", date: "11/20", from: "10:00" }, { mode: "other", date: "2026-11-20" }]) assertEquals(prefLine(bad), null);
  assertEquals(prefLine({ mode: "exact", date: "2026-11-20", from: "25:00" }), "11/20（金）");              // 壊れた時刻は出さない
});

Deno.test("カード: 希望日時は最大 3 件。希望の形式と、LINE と連携しているかを出す。LINE の ID・電話・メールは出さない", () => {
  const prefs = [
    { mode: "exact", date: "2026-11-20", from: "14:00" }, { mode: "range", date: "2026-11-21", from: "10:00", to: "12:00" },
    { mode: "any", note: "平日の夜" }, { mode: "exact", date: "2026-11-24", from: "18:00" },
  ];
  assertEquals(PREFS_MAX, 3);
  const c = cardMessage(view({ status: "contacted", interview_prefs: prefs, answers: { "求人": "ホールスタッフ", "_面接形式希望": "online" }, line_user_id: "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1" }));
  const rows = body(c.blocks).split("\n");
  const at = (head: string) => rows.findIndex((r) => r.startsWith(head));
  assertEquals(rows[at("希望日時：")], "希望日時：①11/20（金）14:00　②11/21（土）10:00〜12:00　③いつでも（平日の夜）　（ほか 1 件は管理画面で）");
  assertEquals(rows[at("希望の形式：")], "希望の形式：オンライン");
  assertEquals(at("希望日時："), at("面接：") + 1);                 // 面接の行のすぐ下
  assertEquals(at("担当："), at("希望の形式：") + 1);
  assertEquals(rows[at("LINE 連携：")], "LINE 連携：あり");
  assert(rows[at("面接：")].includes("希望日時 4 件あり"));          // 今までの「N 件あり」は、そのまま
  const all = JSON.stringify(c);
  assert(!all.includes("Uaaaaaaa") && !all.includes("090") && !all.includes("example.com"), "LINE の ID・電話・メールが入っていない");
  // LINE と連携していない（Indeed など）: ここからは送れない、と書く
  const n = body(cardMessage(view({ status: "contacted" })).blocks);
  assert(n.includes("LINE 連携：なし（この応募者へは、ここから送れません）"));
  assert(!n.includes("希望日時：") && !n.includes("希望の形式："));   // 希望が無ければ、行を足さない
  // 希望の形式: 対面・どちらでも。知らない値は出さない
  assert(body(cardMessage(view({ answers: { "_面接形式希望": "onsite" } })).blocks).includes("希望の形式：対面"));
  assert(body(cardMessage(view({ answers: { "_面接形式希望": "either" } })).blocks).includes("希望の形式：どちらでも"));
  assert(!body(cardMessage(view({ answers: { "_面接形式希望": "<!here>" } })).blocks).includes("希望の形式"));
  // 読めない形だけのときは、希望日時の行は出さない（件数は、面接の行に今までどおり出る）
  const u = body(cardMessage(view({ interview_prefs: [{ d: 1 }, { d: 2 }] })).blocks);
  assert(!u.includes("希望日時：") && u.includes("希望日時 2 件あり"));
  // 選考が終わったあと（採用・不採用など）は、足した行を出さない
  const d = body(cardMessage(view({ status: "rejected", interview_prefs: prefs, answers: { "_面接形式希望": "online" }, line_user_id: "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1" })).blocks);
  assert(!d.includes("希望日時：") && !d.includes("希望の形式：") && !d.includes("LINE 連携"));
});

Deno.test("カード: 「このスレッドの返信は社内の連絡です」を、いつも出す。ボタンは今までどおりリンクだけ", () => {
  for (const x of [{}, { status: "hired" }, { status: "declined" }] as Partial<Applicant>[]) {
    const c = cardMessage(view(x));
    const ctx = (c.blocks as any[]).filter((b) => b.type === "context").flatMap((b) => b.elements.map((e: any) => e.text));
    assertEquals(ctx, ["電話番号・メールアドレス・回答の内容は Slack に出しません。管理画面で確認してください。", THREAD_NOTE]);
    assertEquals(btns(c.blocks), ["管理画面で開く"]);
  }
  assertEquals(THREAD_NOTE, "このスレッドの返信は社内の連絡です（応募者へは送られません）。");
});

Deno.test("足した表示は、履歴（スレッドの行）を増やさない: LINE の ID が入っただけ・形式の希望が入っただけでは、何も書かない", () => {
  const prev = snapOf(view());
  assertEquals(historyLines(prev, view({ line_user_id: "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1" })), []);
  assertEquals(historyLines(prev, view({ answers: { "求人": "ホールスタッフ", "_面接形式希望": "onsite" } })), []);
  assertEquals(Object.keys(snapOf(view())).sort(), Object.keys(prev).sort());   // 控えの形は変えていない
});

// ---- 2026-11-26 カードの［担当者を変更］: 設定（recruit_slack.actions_enabled）が true のときだけ出す ----
Deno.test("ボタンの設定が false・未指定なら、カードは今までと完全に同じ。true のときだけ［担当者を変更］が付く（選考中だけ）", () => {
  const v = view({ status: "contacted", assignee_id: "u1" });
  const base = JSON.stringify(cardMessage(v));
  assertEquals(JSON.stringify(cardMessage(v, {})), base);
  assertEquals(JSON.stringify(cardMessage(v, { actions: false, notificationId: "n1" })), base);
  assertEquals(JSON.stringify(cardMessage(v, { notificationId: "n1" })), base);
  const on = cardMessage(v, { actions: true, notificationId: "n1" });
  assertEquals(btns(on.blocks), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  const b = (on.blocks as any[]).find((x) => x.block_id === "recruit_actions").elements.find((e: any) => e.action_id === ASSIGNEE_ACTION);
  assertEquals([b.action_id, b.value], [ASSIGNEE_ACTION, JSON.stringify({ applicant_id: A1, notification_id: "n1" })]);   // 値は、応募者の id と台帳の番号だけ
  assert(!b.value.includes("試験") && !b.value.includes("090"));
  // ボタン以外（文面・リンク）は、設定で変わらない
  assertEquals(JSON.stringify((on.blocks as any[]).filter((x) => x.block_id !== "recruit_actions")), JSON.stringify(cardMessage(v).blocks));
  assertEquals(on.text, cardMessage(v).text);
  // 選考が終わったあとは、設定が true でも出さない
  assertEquals(btns(cardMessage(view({ status: "hired" }), { actions: true }).blocks), ["管理画面で開く"]);   // 採用・退職には［状態を変更］も出さない
  for (const st of ["rejected", "declined", "noshow"]) assertEquals(btns(cardMessage(view({ status: st }), { actions: true }).blocks), ["状態を変更", "管理画面で開く"]);   // 2026-11-22 間違いを直せるよう、これだけ残す
});

Deno.test("通しの動き: 設定が false のあいだは、どの送信にもボタンが無い。true にすると、次の出来事でカードだけが書き換わる（スレッドの行は増えない）", async () => {
  const w = world();
  await run(w, A1, { kind: "created" });
  assert(!JSON.stringify(w.sent).includes(ASSIGNEE_ACTION), "設定が無い（false）あいだは、ボタンを出さない");
  const before = w.sent.length, threadBefore = threadTexts(w).length;
  w.cfg = { ...w.cfg, actionsEnabled: true };
  const r = await run(w, A1, { kind: "sweep" });
  assertEquals([r.ok, r.replies, r.updated], [true, 0, 1]);
  const upd = w.sent.slice(before);
  assertEquals(upd.map((b) => [b.action, b.notification_id === w.cases[A1].card]), [["update", true]]);
  assertEquals(btns(upd[0].blocks as unknown[]), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  const val = JSON.parse((upd[0].blocks as any[]).find((x) => x.block_id === "recruit_actions").elements[0].value);
  assertEquals(val, { applicant_id: A1, notification_id: w.cases[A1].card });
  assertEquals([threadTexts(w).length, parents(w).length], [threadBefore, 1]);
  // もう一度呼んでも、何も書かない
  const n = w.sent.length; await run(w, A1, { kind: "sweep" }); assertEquals(w.sent.length, n);
  // 設定を false に戻すと、次の出来事でボタンが消える（カードは元の形）
  w.cfg = { ...w.cfg, actionsEnabled: false };
  await run(w, A1, { kind: "sweep" });
  assertEquals(btns(w.sent[w.sent.length - 1].blocks as unknown[]), ["管理画面で開く"]);
});

Deno.test("通しの動き: 最初から設定が true なら、新しい応募のカードにボタンが付く（台帳の番号つき）", async () => {
  const w = world({ cfg: { ...cfg, actionsEnabled: true } });
  await run(w, A1, { kind: "created" });
  const card = w.sent.find((b) => b.event === "recruit_card")!;
  assertEquals(btns(card.blocks as unknown[]), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(JSON.parse((card.blocks as any[]).find((x) => x.block_id === "recruit_actions").elements[0].value).notification_id, card.notification_id);
  const n = w.sent.length; await run(w, A1, { kind: "created" }); assertEquals(w.sent.length, n);   // 控えの印と合っている＝書き直さない
});

Deno.test("担当者の変更（どこから変えても同じ）: 親とカードを書き換え、スレッドに「担当：A → B（操作: だれ）」を 1 件だけ", async () => {
  const w = world({ cfg: { ...cfg, actionsEnabled: true }, applicants: { [A1]: appl({ assignee_id: "u1" }) } });
  await run(w, A1, { kind: "created" });
  const before = threadTexts(w).length;
  w.applicants[A1] = appl({ assignee_id: "u2", last_actor_id: "u1" });   // RPC recruit_assignee_set が入れるのと同じ変化（担当・最後に操作した人）
  const r = await run(w, A1, { kind: "updated" });
  assertEquals(r.ok, true);
  assertEquals(threadTexts(w).slice(before), ["👤 担当：担当 花子 → 店長 次郎（操作: 担当 花子）"]);
  const card = w.sent.filter((b) => b.action === "update" && b.notification_id === w.cases[A1].card).pop()!;
  assert(body(card.blocks as unknown[]).includes("担当：店長 次郎"));
  const n = w.sent.length; await run(w, A1, { kind: "updated" }); await run(w, A1, { kind: "sweep" });
  assertEquals(w.sent.length, n, "同じ知らせが二度届いても、二度は書かない");
});

// ---- 2026-11-27 カードの［応募者へ LINE 返信］: LINE と連携している応募者にだけ。送信のスイッチが OFF のあいだは、テスト用の応募者にだけ ----
Deno.test("［応募者へ LINE 返信］を出す条件: ボタンの設定が true・選考中・LINE 連携あり・（送信のスイッチが true か、テスト用の応募者）", () => {
  const LID = "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
  const linked = view({ status: "contacted", line_user_id: LID });
  const test = view({ status: "contacted", line_user_id: LID, answers: { "求人": "ホールスタッフ", _test: true } });
  const none = view({ status: "contacted" });
  const base = JSON.stringify(cardMessage(linked));
  // ボタンの設定が false なら、送信のスイッチが何であっても、カードは今までと同じ
  for (const o of [{}, { send: true }, { actions: false, send: true }, { send: false }]) assertEquals(JSON.stringify(cardMessage(linked, o)), base);
  assertEquals(JSON.stringify(cardMessage(test, { send: true })), JSON.stringify(cardMessage(test)));
  // 実在の応募者（印なし）: 送信のスイッチが false のあいだは、送るボタンを出さない
  assertEquals(btns(cardMessage(linked, { actions: true }).blocks), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(btns(cardMessage(linked, { actions: true, send: false }).blocks), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(btns(cardMessage(linked, { actions: true, send: true }).blocks), ["採用を決める", "応募者へ LINE 返信", "状態を変更", "担当者を変更", "管理画面で開く"]);   // 2026-11-30: 送信のスイッチが true なら、採用のボタンも出る
  // テスト用の応募者: 送信のスイッチが false でも出す（通しの確認用）
  const c = cardMessage(test, { actions: true, notificationId: "n1" });
  assertEquals(btns(c.blocks), ["面接を確定", "採用を決める", "応募者へ LINE 返信", "状態を変更", "担当者を変更", "管理画面で開く"]);   // 2026-11-29: テスト用の応募者には、面接のボタンも出る
  const b = (c.blocks as any[]).find((x) => x.block_id === "recruit_actions").elements.find((e: any) => e.action_id === LINE_ACTION);
  assertEquals([b.action_id, b.value], [LINE_ACTION, JSON.stringify({ applicant_id: A1, notification_id: "n1" })]);
  assert(!JSON.stringify(c).includes(LID), "LINE の ID は、ボタンの値にもカードにも入れない");
  // LINE と連携していない応募者: ボタンを出さず、「送れません」と書く
  const n = cardMessage(none, { actions: true, send: true });
  assertEquals(btns(n.blocks), ["採用を決める", "状態を変更", "担当者を変更", "管理画面で開く"]);
  assert(body(n.blocks).includes("LINE 連携：なし（この応募者へは、ここから送れません）"));
  // 選考が終わったあとは、出さない
  assertEquals(btns(cardMessage(view({ status: "rejected", line_user_id: LID }), { actions: true, send: true }).blocks), ["状態を変更", "管理画面で開く"]);   // 2026-11-22 終了後は［状態を変更］だけ
  assertEquals(test.isTest, true); assertEquals(linked.isTest, false);
  assertEquals(view({ answers: { _test: "true" } as any }).isTest, false);   // 文字の "true" は印として扱わない（DB の側は文字で比べるが、こちらは厳しい側に倒す）
});

Deno.test("通しの動き: 送信のスイッチは、設定（cfg.sendEnabled）からカードへ渡る。スレッドの行は増えない", async () => {
  const w = world({ cfg: { ...cfg, actionsEnabled: true }, applicants: { [A1]: appl({ line_user_id: "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1" } as Partial<Applicant>) } });
  await run(w, A1, { kind: "created" });
  assert(!JSON.stringify(w.sent).includes(LINE_ACTION), "送信のスイッチが false のあいだ、実在の応募者のカードに、送るボタンは無い");
  const th = threadTexts(w).length;
  w.cfg = { ...w.cfg, sendEnabled: true };
  await run(w, A1, { kind: "sweep" });
  assertEquals(btns(w.sent[w.sent.length - 1].blocks as unknown[]), ["採用を決める", "応募者へ LINE 返信", "状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(threadTexts(w).length, th);
  assert(!JSON.stringify(w.sent).includes("Uaaaaaaa") && !JSON.stringify(w.cases).includes("Uaaaaaaa"));
});

// ---- 2026-11-29 カードの［面接を確定］［面接を変更］［面接を取り消す］ ----
Deno.test("面接のボタンを出す条件: ボタンの設定が true・選考中・（実在の応募者は、面接をここから確定できる設定のときだけ／テスト用の応募者は、いつでも）", () => {
  const real = view({ status: "contacted" });
  const set = view({ status: "interview_set", interview_at: "2026-11-20T05:00:00Z", interview_mode: "online" });
  const test = view({ status: "contacted", answers: { "求人": "ホールスタッフ", _test: true } });
  // ボタンの設定が false なら、面接の設定が何であっても、カードは今までと同じ
  for (const o of [{ interview: true }, { actions: false, interview: true, send: true }]) assertEquals(JSON.stringify(cardMessage(real, o)), JSON.stringify(cardMessage(real)));
  // 実在の応募者: 面接の設定が false のあいだは、面接のボタンを出さない（送信のスイッチだけ true でも出さない）
  assertEquals(btns(cardMessage(real, { actions: true }).blocks), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(btns(cardMessage(real, { actions: true, send: true }).blocks), ["採用を決める", "状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(btns(cardMessage(real, { actions: true, send: true, interview: true }).blocks), ["面接を確定", "採用を決める", "状態を変更", "担当者を変更", "管理画面で開く"]);
  // 面接が決まっているとき: ［面接を変更］と［面接を取り消す］
  const c = cardMessage(set, { actions: true, send: true, interview: true, notificationId: "n1" });
  assertEquals(btns(c.blocks), ["面接を変更", "面接を取り消す", "採用を決める", "状態を変更", "担当者を変更", "管理画面で開く"]);
  const els = (c.blocks as any[]).find((x) => x.block_id === "recruit_actions").elements;
  assertEquals(els.slice(0, 2).map((e: any) => [e.action_id, e.value]), [[INTERVIEW_ACTION, JSON.stringify({ applicant_id: A1, notification_id: "n1" })], [INTERVIEW_CANCEL_ACTION, JSON.stringify({ applicant_id: A1, notification_id: "n1" })]]);
  // テスト用の応募者: 設定が false でも出す（通しの確認用）。選考が終わったら出さない
  assertEquals(btns(cardMessage(test, { actions: true }).blocks), ["面接を確定", "採用を決める", "状態を変更", "担当者を変更", "管理画面で開く"]);
  assertEquals(btns(cardMessage(view({ status: "hired", interview_at: "2026-11-20T05:00:00Z" }), { actions: true, send: true, interview: true }).blocks), ["管理画面で開く"]);
});

// ---- 2026-11-30 カードの［採用を決める］と、招待リンクの合言葉を伏せること ----
Deno.test("［採用を決める］を出す条件: ボタンの設定が true・選考中・（実在の応募者は、送信のスイッチが true のときだけ／テスト用の応募者は、いつでも）", () => {
  const real = view({ status: "interviewed" }), test = view({ status: "interviewed", answers: { "求人": "ホールスタッフ", _test: true } });
  for (const o of [{ send: true }, { actions: false, send: true }]) assertEquals(JSON.stringify(cardMessage(real, o)), JSON.stringify(cardMessage(real)));   // ボタンの設定が false なら、今までと同じ
  assertEquals(btns(cardMessage(real, { actions: true }).blocks), ["状態を変更", "担当者を変更", "管理画面で開く"]);
  const c = cardMessage(real, { actions: true, send: true, notificationId: "n1" });
  assertEquals(btns(c.blocks), ["採用を決める", "状態を変更", "担当者を変更", "管理画面で開く"]);
  const b = (c.blocks as any[]).find((x) => x.block_id === "recruit_actions").elements[0];
  assertEquals([b.action_id, b.value], [HIRE_ACTION, JSON.stringify({ applicant_id: A1, notification_id: "n1" })]);
  assert(btns(cardMessage(test, { actions: true }).blocks).includes("採用を決める"));
  for (const st of ["hired", "rejected", "declined"]) assert(!btns(cardMessage(view({ status: st, answers: { _test: true } }), { actions: true, send: true }).blocks).includes("採用を決める"));   // 採用・不採用・辞退のあとは出さない
});

Deno.test("招待リンクの合言葉は、スレッドに出す本文から伏せる（リンクを知っていると、本人として入社登録できてしまうため）", () => {
  const body = "試験 太郎さん\n\n採用が決まりましたので、入社手続きのご登録をお願いいたします。\n\nhttps://mirai-oss.github.io/nippo/?invite=0123456789abcdef0123456789abcdef\n\nご不明な点があれば、このままご返信ください。";
  const out = excerpt(body, 500);
  assert(out.includes("?invite=（省略）") && !out.includes("0123456789abcdef"));
  assertEquals(maskPII("https://x.example/?a=1&invite=ABCDEF0123456789abcdef0123456789 です"), "https://x.example/?a=1&invite=（省略） です");
  assertEquals(maskPII("invite=123 は短いので、そのまま"), "invite=123 は短いので、そのまま");
  const m: Msg = { id: M1, channel: "line", direction: "out", body, sent_at: "2026-11-16T02:00:00Z" };
  assert(!messageLine(m, { bodyChars: 200, staffName: "担当 花子" }).includes("0123456789abcdef"));
});

Deno.test("親投稿の 2 行目: 応募・LINE・フォーム・面接・採用の進み具合を絵で出す（済みは●太字・まだは○。絵文字なし）", () => {
  const strip0 = parentMessage(view()).blocks as any[];
  assert(strip0[0].text.text.includes("○ LINE未連携") && strip0[0].text.text.includes("○ フォーム未受信") && strip0[0].text.text.includes("○ 採用") && strip0[0].text.text.includes("● *応募*"));
  const strip1 = parentMessage(view({ line_user_id: "Uxxxx", form_received_at: "2026-11-16T02:00:00Z", status: "interview_set", interview_at: "2026-11-20T05:00:00Z" })).blocks as any[];
  const t = strip1[0].text.text as string;
  assert(t.includes("● *LINE連携*") && t.includes("● *フォーム受信*") && t.includes("● *面接 ") && t.includes("○ 採用"));
  assert(!t.includes("Uxxxx"));   // LINE の ID は出さない
});

// ---- 2026-11-20 カードの［LINE 案内文］: LINE 未連携の Indeed 応募者（とテスト用）にだけ。選考中のみ。送信スイッチには関係なく出す ----
Deno.test("［LINE 案内文］を出す条件: ボタンの設定が true・選考中・LINE 未連携・Indeed（かテスト用）", () => {
  const ind = view({ source: "indeed", status: "contacted" });
  assert(btnsAll(cardMessage(ind, { actions: true }).blocks).includes("LINE 案内文"));
  assert(btnsAll(cardMessage(ind, { actions: true, send: true }).blocks).includes("LINE 案内文"));
  assert(!btnsAll(cardMessage(ind).blocks).includes("LINE 案内文"));                                              // 設定が false なら今までどおり
  assert(!btnsAll(cardMessage(view({ source: "indeed", status: "contacted", line_user_id: "Uxxxx" }), { actions: true }).blocks).includes("LINE 案内文"));   // 連携済みは出さない
  assert(!btnsAll(cardMessage(view({ source: "form", status: "contacted" }), { actions: true }).blocks).includes("LINE 案内文"));                              // Indeed 以外は出さない
});

Deno.test("2026-11-22 応募の区分: form_key が al＝PA（アルバイト）／shain＝社員／それ以外は出さない。親の見出しとカードに出る", () => {
  assertEquals([kindOf("al"), kindOf("shain"), kindOf(null), kindOf("x")], ["PA", "社員", null, null]);
  const mk = (form_key: string | null) => viewOf(appl({ form_key } as any), { storeName: "鳥一代 本店", now: Date.now() });
  assertEquals(parentTitle(mk("al")), "👤 採用管理｜試験 太郎｜鳥一代 本店｜PA");
  assert(parentTitle(mk("shain")).endsWith("｜社員"));
  assertEquals(parentTitle(mk(null)), "👤 採用管理｜試験 太郎｜鳥一代 本店");
  const body = (v: ReturnType<typeof mk>) => JSON.stringify(cardMessage(v, {}).blocks);
  assert(body(mk("al")).includes("応募区分：PA（アルバイト）") && body(mk("shain")).includes("応募区分：社員") && !body(mk(null)).includes("応募区分"));
  assert(parentMessage(mk("al")).text.includes("｜PA"));
});
Deno.test("2026-11-22 ［状態を変更］: 選考中は出る／不採用・辞退・連絡なしは、それだけ残る（間違いを直せる）／採用・退職には出さない／設定が false なら出さない", () => {
  const find = (a: any, o: any) => JSON.stringify(cardMessage(viewOf(appl(a), { storeName: "本店", now: Date.now() }), o).blocks).includes(STATUS_ACTION);
  assert(find({ status: "contacted" }, { actions: true }));
  assert(find({ status: "declined" }, { actions: true }));
  assert(find({ status: "rejected" }, { actions: true }));
  assert(!find({ status: "hired" }, { actions: true }));
  assert(!find({ status: "retired" }, { actions: true }));
  assert(!find({ status: "contacted" }, {}));
  assert(!find({ status: "declined" }, {}));
});

// ---- 会社ごとの送り先 ----
const OTHER = "hr.saiyo.nstyle";
const route = (s: string | null) => (s === "s1" ? "hr.saiyo" : OTHER);   // s1 は元の場所の会社の店。店なし・ほかの会社の店は別の場所
const channelsOfNewSends = (w: World, from: number) => [...new Set(w.sent.slice(from).filter((b) => b.action === "send").map((b) => b.channel_key))];
const inbound = (idx: number) => ({ id: `4444444${idx}-4444-4444-8444-444444444444`, applicant_id: A1, channel: "line", direction: "in", body: "こんにちは", sent_at: "2026-11-16T02:30:00Z" } as unknown as Msg);

Deno.test("送り先: 行が無い（元のキーが返る）あいだは、今までと同じで、移さない", async () => {
  const w = world({ route: () => "hr.saiyo" });
  await run(w);
  w.applicants[A1] = appl({ store_id: "s2" });
  await run(w);
  assertEquals(parents(w).length, 1);
  assertEquals(channelsOfNewSends(w, 0), ["hr.saiyo"]);
});

Deno.test("送り先: 店なしは別の場所に開き、店が決まったら正しい場所へ作り直す。古い親とカードからは名前を消し、以後の返信と統合は新しいほうへ", async () => {
  const w = world({ route, applicants: { [A1]: appl({ store_id: null }) } });
  await run(w);
  const first = { ...w.cases[A1] };
  assertEquals(first.channel_key, OTHER);
  w.applicants[A1] = appl({ store_id: "s1" });
  const before = w.sent.length;
  assertEquals((await run(w)).ok, true);
  const now = w.cases[A1];
  assertEquals([now.channel_key, now.moves, now.moved_old], ["hr.saiyo", 1, []]);
  assert(now.ts !== first.ts && now.parent !== first.parent && now.card !== first.card);
  assertEquals(parents(w).length, 2);
  const hidden = w.sent.slice(before).filter((b) => b.action === "update" && (b.notification_id === first.parent || b.notification_id === first.card));
  assertEquals(hidden.length, 2);
  assert(hidden.every((b) => !JSON.stringify(b).includes("試験 太郎") && String(b.text).includes("別の場所へ移しました")));
  assertEquals(channelsOfNewSends(w, before), ["hr.saiyo"]);
  // 返信（催促も同じ控えの channel_key と ts を使う）は、新しいスレッドへ
  w.msgs.push(inbound(1));
  const b2 = w.sent.length;
  await run(w, A1, { kind: "message", ref: inbound(1).id });
  const reply = w.sent.slice(b2).find((b) => b.action === "send");
  assertEquals([reply?.channel_key, reply?.thread_ts], ["hr.saiyo", now.ts]);
  // 同じ状態でもう一度呼んでも、何も増えない
  const b3 = w.sent.length;
  await run(w);
  assertEquals(w.sent.length, b3);
  // 統合のお知らせも新しいスレッドへ
  w.cases[A2] = { parent: "p2", card: "c2", ts: "1.2", channel_key: OTHER, merged_into: A1 };
  w.cases[A1] = { ...w.cases[A1], merged_from: [{ id: A2, mode: "closed" }] };
  const b4 = w.sent.length;
  await run(w);
  const note = w.sent.slice(b4).find((b) => b.action === "send" && String(b.text).includes("まとめました") && b.thread_ts === now.ts);
  assertEquals(note?.channel_key, "hr.saiyo");
});

Deno.test("送り先: 新しい親を出せなかったら古い親のまま通知を続け、次の実行でやり直して 1 回だけ移る", async () => {
  const w = world({ route, applicants: { [A1]: appl({ store_id: null }) } });
  await run(w);
  const first = { ...w.cases[A1] };
  w.applicants[A1] = appl({ store_id: "s1" });
  w.failSend = (b) => b.channel_key === "hr.saiyo";
  w.msgs.push(inbound(2));
  const before = w.sent.length;
  await run(w, A1, { kind: "message", ref: inbound(2).id });
  assertEquals([w.cases[A1].ts, w.cases[A1].channel_key, w.cases[A1].moves ?? 0, w.cases[A1].retry], [first.ts, OTHER, 0, true]);
  assert(w.sent.slice(before).some((b) => b.action === "send" && b.thread_ts === first.ts), "返信は古いスレッドに出る");
  w.failSend = () => false;
  await run(w, A1, { kind: "sweep" });
  await run(w, A1, { kind: "sweep" });
  assertEquals([w.cases[A1].channel_key, w.cases[A1].moves, w.cases[A1].retry], ["hr.saiyo", 1, false]);
  assertEquals(parents(w).length, 2);
});

Deno.test("送り先: 呼び出せないときは元の場所に開き、移さない。店なしの前からのスレッドも移さない", async () => {
  const w = world({ route: () => null, applicants: { [A1]: appl({ store_id: null }) } });
  await run(w);
  assertEquals(w.cases[A1].channel_key, "hr.saiyo");
  w.route = route;   // 店が無いあいだは、別の場所が返っても移さない
  await run(w);
  assertEquals([w.cases[A1].channel_key, parents(w).length], ["hr.saiyo", 1]);
});

Deno.test("送り先: 行を全部止めて戻したあと、ほかの会社の店のスレッドは元の場所へ移らない。戻している間の新しい応募は元の場所", async () => {
  const w = world({ route, applicants: { [A1]: appl({ store_id: "s2" }) } });
  await run(w);
  assertEquals(w.cases[A1].channel_key, OTHER);
  const ts = w.cases[A1].ts;
  // 戻し: slack_channel_for はどの店にも元のキー、はっきり当たる行は無い
  w.route = () => "hr.saiyo";
  w.explicit = () => null;
  w.applicants[A1] = appl({ store_id: "s2", status: "contacted" });
  const before = w.sent.length;
  assertEquals((await run(w)).ok, true);
  assertEquals([w.cases[A1].channel_key, w.cases[A1].ts, w.cases[A1].moves ?? 0, parents(w).length], [OTHER, ts, 0, 1]);
  assert(channelsOfNewSends(w, before).every((c) => c === OTHER));
  w.applicants[A2] = appl({ id: A2, store_id: "s2" });
  await run(w, A2);
  assertEquals(w.cases[A2].channel_key, "hr.saiyo");
});
