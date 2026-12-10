// deno test supabase/functions/_shared/import-rerun.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { canRerun, importRerunHandlers, parseRerunValue, RERUN_ACTION } from "./import-rerun.ts";

const SID = "93f58c1e-e6e3-4c56-a1d1-9f8f04fc097e";
const ok = { j: "dinii-payment-ns", s: SID, n: "鳥一代 恵比寿", d: "2026-12-09", c: "store.ebisu" };

Deno.test("value の検査: 正しい形だけ通す", () => {
  assertEquals(parseRerunValue(ok)?.job, "dinii-payment-ns");
  assertEquals(parseRerunValue({ ...ok, t: 1 })?.test, true);
  for (const bad of [null, "x", { ...ok, j: "smaregi-payroll" }, { ...ok, j: "rm -rf" }, { ...ok, s: "abc" }, { ...ok, d: "12/9" }, { ...ok, c: "Store Ebisu" }]) assertEquals(parseRerunValue(bad), null);
});
Deno.test("押せる人: 本部・社長・マスター／所属店舗の社員・店長。アルバイト・他店の社員は不可", () => {
  const a = (role: string, is_master = false) => ({ user_id: "u", role, is_master, name: "x" });
  assertEquals(canRerun(a("HQ"), false), true); assertEquals(canRerun(a("CEO"), false), true); assertEquals(canRerun(a("AL", true), false), true);
  assertEquals(canRerun(a("SHAIN"), true), true); assertEquals(canRerun(a("TENCHO"), true), true);
  assertEquals(canRerun(a("SHAIN"), false), false); assertEquals(canRerun(a("AL"), true), false);
});

// ---- ハンドラ（DB と Slack は差し替え）----
function run(role: string, belongs: boolean, insertError: { code: string } | null = null, value: unknown = ok) {
  const inserts: unknown[] = []; const sent: Record<string, unknown>[] = []; const msgs: string[] = []; const tasks: Promise<unknown>[] = [];
  const sb = { from: (t: string) => t === "user_stores"
    ? { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: belongs ? { store_id: SID } : null }) }) }) }) }
    : { insert: async (r: unknown) => { inserts.push(r); return { error: insertError }; } } };
  const h = importRerunHandlers({
    text: (s) => new Response(s), ephemeralLater: async (m) => { msgs.push(m); },
    waitUntil: (p) => { tasks.push(p); }, sendSlack: async (b) => { sent.push(b); return {}; },
  })[RERUN_ACTION];
  const payload = { response_url: "https://x", message: { ts: "1.1", thread_ts: "1.0" } };
  // 返事は処理より先に返る（Slack の 3 秒）。処理は waitUntil の中
  return { go: async () => { const res = await h({ sb, payload, actor: { user_id: "u1", role, is_master: false, name: "山田 太郎" }, value }); const queued = tasks.length; await Promise.all(tasks); return { res, queued }; }, inserts, sent, msgs };
}
Deno.test("返事は先に空で返り、処理は waitUntil の中で行われる", async () => {
  const r = run("SHAIN", true); const { res, queued } = await r.go();
  assertEquals(res.status, 200); assertEquals(await res.text(), ""); assertEquals(queued, 1); assertEquals(r.inserts.length, 1);
});
Deno.test("店舗の社員が押す → 再実行の依頼を 1 行積み、スレッドへ受付を出す", async () => {
  const r = run("SHAIN", true); await r.go();
  assertEquals(r.inserts.length, 1);
  const row = r.inserts[0] as Record<string, any>;
  assertEquals(row.job, "dinii-payment-ns"); assertEquals(row.status, "pending"); assertEquals(row.notify_ref.thread_ts, "1.0"); assertEquals(row.notify_ref.channel_key, "store.ebisu"); assertEquals(row.notify_ref.date, "2026-12-09");
  assertEquals(r.sent.length, 1); assertEquals(r.sent[0].thread_ts, "1.0"); assertEquals(r.sent[0].channel_key, "store.ebisu");
});
Deno.test("他店の社員・アルバイトは依頼できない（何も積まない）", async () => {
  for (const [role, belongs] of [["SHAIN", false], ["AL", true]] as const) { const r = run(role, belongs); await r.go(); assertEquals(r.inserts.length, 0); assertEquals(r.msgs.length, 1); }
});
Deno.test("テスト投稿のボタン・形の違う value は何も実行しない", async () => {
  for (const v of [{ ...ok, t: 1 }, { ...ok, j: "other" }]) { const r = run("HQ", false, null, v); await r.go(); assertEquals(r.inserts.length, 0); }
});
Deno.test("同じ取込がもう依頼中（一意制約）なら重ねず、案内だけ出す", async () => {
  const r = run("TENCHO", true, { code: "23505" }); await r.go(); assertEquals(r.sent.length, 0); assertEquals(r.msgs[0].includes("依頼中"), true);
});
