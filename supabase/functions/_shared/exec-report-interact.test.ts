// ボタン操作の流れを、疑似 DB で確認する（本番には触らない）
import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { execReportHandlers } from "./exec-report-interact.ts";
import { AI_READ, AI_LIKE, AI_COMMENT, CALLBACK_COMMENT } from "./exec-report.ts";

const R = "11111111-1111-4111-8111-111111111111", AUTHOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", ME = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", N = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// deno-lint-ignore no-explicit-any
function fakeDb(init: Record<string, any[]>) {
  // deno-lint-ignore no-explicit-any
  const tables: Record<string, any[]> = JSON.parse(JSON.stringify(init));
  const log: string[] = [];
  // deno-lint-ignore no-explicit-any
  const from = (t: string): any => {
    tables[t] ??= [];
    // deno-lint-ignore no-explicit-any
    let filters: [string, string, any][] = []; let op = "select"; let payload: any = null; let head = false; let single = false;
    // deno-lint-ignore no-explicit-any
    const rows = () => tables[t].filter((r: any) => filters.every(([k, m, v]) => m === "eq" ? r[k] === v : m === "neq" ? r[k] !== v : (v as unknown[]).includes(r[k])));
    // deno-lint-ignore no-explicit-any
    const run = (): any => {
      if (op === "insert") { const row = { id: crypto.randomUUID(), ...payload }; tables[t].push(row); log.push(`insert ${t}`); return { data: single ? { id: row.id } : [row], error: null }; }
      if (op === "upsert") { tables[t] = tables[t].filter((r) => !(r.report_id === payload.report_id && r.user_id === payload.user_id)); tables[t].push(payload); log.push(`upsert ${t}`); return { data: null, error: null }; }
      if (op === "delete") { const del = rows(); tables[t] = tables[t].filter((r) => !del.includes(r)); log.push(`delete ${t}`); return { data: del, error: null }; }
      const rs = rows();
      return { data: single ? (rs[0] ?? null) : rs, count: rs.length, error: null };
    };
    // deno-lint-ignore no-explicit-any
    const q: any = {
      select: (_c?: string, o?: { head?: boolean }) => { head = !!o?.head; return q; },
      insert: (p: unknown) => { op = "insert"; payload = p; return q; }, upsert: (p: unknown) => { op = "upsert"; payload = p; return q; },
      delete: () => { op = "delete"; return q; },
      eq: (k: string, v: unknown) => { filters.push([k, "eq", v]); return q; }, neq: (k: string, v: unknown) => { filters.push([k, "neq", v]); return q; },
      in: (k: string, v: unknown[]) => { filters.push([k, "in", v]); return q; },
      single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
      // deno-lint-ignore no-explicit-any
      then: (ok: (v: any) => unknown) => ok(head ? { count: rows().length, data: null, error: null } : run()),
    };
    return q;
  };
  return { sb: { from }, tables, log };
}
function setup(extra: Record<string, unknown[]> = {}) {
  const db = fakeDb({
    reports: [{ id: R, kind: "daily", author_id: AUTHOR, report_date: "2026-12-11" }],
    users: [{ id: AUTHOR, name: "投稿 者" }, { id: ME, name: "確認 者" }],
    notification_deliveries: [{ id: N, channel_key: "hq.exec", thread_ts: "111.222", payload: { text: "t", blocks: [{ type: "section" }, { type: "context", elements: [{ type: "mrkdwn", text: "古い" }] }] } }],
    ...extra,
  });
  const sent: Record<string, unknown>[] = []; const pending: Promise<unknown>[] = []; const eph: string[] = []; const modals: unknown[] = [];
  const h = execReportHandlers({
    text: (s) => new Response(s), json: (o) => new Response(JSON.stringify(o)),
    ephemeral: (m) => { eph.push(m); return new Response(""); }, openModal: (_t, v) => { modals.push(v); return Promise.resolve(new Response("")); },
    waitUntil: (p) => { pending.push(p); }, sendSlack: (b) => { sent.push(b); return Promise.resolve({ ok: true }); },
  });
  // deno-lint-ignore no-explicit-any
  const ctx = (role = "TEAM", userId = ME, over: any = {}) => ({ sb: db.sb, payload: { trigger_id: "t", response_url: "u", ...over }, actor: { user_id: userId, role, is_master: false, name: "確認 者" }, notificationId: N, value: { report_id: R, notification_id: N } as Record<string, unknown> });
  return { db, sent, pending, eph, modals, h, ctx, flush: () => Promise.all(pending) };
}

Deno.test("既読: report_reads に 1 行・カードの集計行が更新される・押し直しても 1 行", async () => {
  const s = setup();
  await s.h[AI_READ](s.ctx()); await s.flush();
  assertEquals(s.db.tables.report_reads.length, 1);
  assertEquals(s.db.tables.report_reads[0].user_id, ME);
  await s.h[AI_READ](s.ctx()); await s.flush();
  assertEquals(s.db.tables.report_reads.length, 1);
  const upd = s.sent.at(-1)!;
  assertEquals(upd.action, "update"); assertEquals(upd.notification_id, N);
  // deno-lint-ignore no-explicit-any
  const ctxBlock = (upd.blocks as any[]).find((b) => b.type === "context");
  assert(ctxBlock.elements[0].text.includes("既読 1名（確認者）"));
});

Deno.test("既読: 投稿者本人・権限のない人・日報でないものは書かない", async () => {
  const s = setup();
  await s.h[AI_READ](s.ctx("TEAM", AUTHOR));
  await s.h[AI_READ](s.ctx("STAFF"));
  assertEquals(s.db.tables.report_reads?.length ?? 0, 0);
  assertEquals(s.eph.length, 2);
  const c = s.ctx(); c.value = { report_id: "not-a-uuid" };
  await s.h[AI_READ](c);
  assertEquals(s.db.tables.report_reads?.length ?? 0, 0);
});

Deno.test("リアクション: 押すと追加（既読にもなる）・もう一度押すと取り消し・投稿者へ通知は追加のときだけ", async () => {
  const s = setup();
  await s.h[AI_LIKE](s.ctx()); await s.flush();
  assertEquals(s.db.tables.report_likes.length, 1);
  assertEquals(s.db.tables.report_reads.length, 1);
  assertEquals(s.db.tables.notifications.length, 1);
  assertEquals(s.db.tables.notifications[0].recipient_id, AUTHOR);
  assertEquals(s.db.tables.notifications[0].type, "report_feedback");
  await s.h[AI_LIKE](s.ctx()); await s.flush();
  assertEquals(s.db.tables.report_likes.length, 0);
  assertEquals(s.db.tables.notifications.length, 1);
});

Deno.test("コメント: ボタンで窓が開く → 送信で report_comments・通知・既読・スレッド返信・カード更新", async () => {
  const s = setup();
  await s.h[AI_COMMENT](s.ctx());
  assertEquals(s.modals.length, 1);
  const view = { private_metadata: JSON.stringify({ report_id: R, notification_id: N }), state: { values: { body: { body: { value: "お疲れさま" } } } } };
  const res = await s.h[CALLBACK_COMMENT](s.ctx("TEAM", ME, { view })); await s.flush();
  assertEquals(await res.text(), "");
  assertEquals(s.db.tables.report_comments.length, 1);
  assertEquals(s.db.tables.report_comments[0].body, "お疲れさま");
  assertEquals(s.db.tables.report_comments[0].author_id, ME);
  assertEquals(s.db.tables.notifications.length, 1);
  assertEquals(s.db.tables.report_reads.length, 1);
  const post = s.sent.find((x) => x.action === "send")!;
  assertEquals(post.thread_ts, "111.222"); assertEquals(post.channel_key, "hq.exec");
  assert(String(post.text).includes("お疲れさま"));
  assert(s.sent.some((x) => x.action === "update"));
});

Deno.test("コメント: 空は入力窓にエラーを返し、何も書かない", async () => {
  const s = setup();
  const view = { private_metadata: JSON.stringify({ report_id: R, notification_id: N }), state: { values: { body: { body: { value: "  " } } } } };
  const res = await s.h[CALLBACK_COMMENT](s.ctx("TEAM", ME, { view }));
  assertEquals((await res.json()).response_action, "errors");
  assertEquals(s.db.tables.report_comments?.length ?? 0, 0);
});

Deno.test("コメント: 投稿者本人はコメントできる（通知・既読は付かない）", async () => {
  const s = setup();
  const view = { private_metadata: JSON.stringify({ report_id: R, notification_id: N }), state: { values: { body: { body: { value: "補足です" } } } } };
  await s.h[CALLBACK_COMMENT](s.ctx("TEAM", AUTHOR, { view })); await s.flush();
  assertEquals(s.db.tables.report_comments.length, 1);
  assertEquals(s.db.tables.notifications?.length ?? 0, 0);
  assertEquals(s.db.tables.report_reads?.length ?? 0, 0);
});
