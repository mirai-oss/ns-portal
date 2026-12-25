// .github/scripts/attendance-resync.mjs の試験（通信はにせもの）。実行: node --test test/attendance-resync.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chunks, defaultRanges, run } from "../.github/scripts/attendance-resync.mjs";

test("5日ずつ・月をまたがない・すき間も重なりもない（最後の1日は前に足す）", () => {
  const c = chunks("2026-12-01", "2026-12-31");
  assert.equal(c[0][0], "2026-12-01");
  assert.equal(c.at(-1)[1], "2026-12-31");
  for (let i = 1; i < c.length; i++) assert.equal(new Date(c[i][0]) - new Date(c[i - 1][1]), 86400000);
  for (const [f, t] of c) assert.ok((new Date(t) - new Date(f)) / 86400000 + 1 <= 6);
  assert.deepEqual(c.at(-1), ["2026-12-26", "2026-12-31"]);
  const two = chunks("2026-11-28", "2026-12-03");
  assert.deepEqual(two, [["2026-11-28", "2026-11-30"], ["2026-12-01", "2026-12-03"]]);
});
test("いつもの範囲: 25日は当月の1〜24日だけ／1日は前月の全部だけ／5日は前月の全部と当月1〜4日", () => {
  assert.deepEqual(defaultRanges("2026-12-25"), [["2026-12-01", "2026-12-24"]]);
  assert.deepEqual(defaultRanges("2027-01-01"), [["2026-12-01", "2026-12-31"]]);
  assert.deepEqual(defaultRanges("2027-01-05"), [["2026-12-01", "2026-12-31"], ["2027-01-01", "2027-01-04"]]);
  assert.deepEqual(defaultRanges("2027-03-01"), [["2027-02-01", "2027-02-28"]]);
  assert.deepEqual(defaultRanges("2026-12-11"), [["2026-12-01", "2026-12-10"]]);
});

const res = (status, j) => ({ ok: status === 200, status, json: async () => j });
function fake(handler) {
  const seen = [];
  return { seen, f: async (url, opt) => {
    if (url.includes("smaregi_contracts")) return res(200, [{ contract_id: "c-one" }, { contract_id: "c-two" }]);
    const body = JSON.parse(opt.body); seen.push({ url, body });
    return handler(url, body, seen);
  } };
}
const base = { env: { SR_KEY: "k" }, sleep: async () => {}, now: Date.parse("2026-12-25T00:00:00Z") };
const okSync = (u) => (u.includes("labor_cost_apply_payroll") ? res(200, { ok: true }) : res(200, { ok: true, inserted: 2, errorCount: 0, elapsed_ms: 1000, errors: ["staff 999 秘密"], rejected: [{ name: "山田" }] }));

test("契約ごとに呼ぶ・全部OKなら成功・最後に按分・ログに氏名や契約IDを出さない", async () => {
  const lines = []; const k = fake(okSync);
  const r = await run({ ...base, fetchImpl: k.f, log: (l) => lines.push(l) });
  assert.equal(r.ok, true);
  const sync = k.seen.filter((x) => x.url.includes("attendance-sync"));
  assert.equal(sync.length, r.jobs.length * 2);
  assert.ok(sync.every((x) => x.body.contract_id && x.body.date_from && x.body.date_to && !("dry_run" in x.body)));
  assert.equal(k.seen.filter((x) => x.url.includes("labor_cost_apply_payroll")).length, 1);
  assert.ok(!/山田|999|c-one|c-two/.test(lines.join("\n")));
});
const target = (u, body) => u.includes("attendance-sync") && body.contract_id === "c-two" && body.date_from === "2026-12-06";
const calls = (k) => k.seen.filter((x) => x.body.contract_id === "c-two" && x.body.date_from === "2026-12-06").length;
for (const [name, bad] of [["504", () => res(504, { code: "IDLE_TIMEOUT" })], ["546", () => res(546, null)], ["こちらの打ち切り", () => { const e = new Error("x"); e.name = "TimeoutError"; throw e; }]]) {
  test(`時間切れ（${name}）は1回だけ呼ぶ。失敗にして、ほかの分は続ける・按分もする`, async () => {
    const k = fake((u, body) => (target(u, body) ? bad() : okSync(u)));
    const r = await run({ ...base, fetchImpl: k.f, log: () => {} });
    assert.equal(r.ok, false);
    assert.equal(r.failed.length, 1);
    assert.equal(calls(k), 1);
    assert.ok(k.seen.some((x) => x.body.date_from === "2026-12-21" || x.body.date_from === "2026-12-16"));
    assert.ok(k.seen.some((x) => x.url.includes("labor_cost_apply_payroll")));
  });
}
test("HTTPの失敗・通信の失敗はもう1回呼ぶ（2回目で成功すれば成功）", async () => {
  for (const first of [() => res(500, null), () => { throw new TypeError("net"); }]) {
    let n = 0;
    const k = fake((u, body) => (target(u, body) && n++ === 0 ? first() : okSync(u)));
    const r = await run({ ...base, fetchImpl: k.f, log: () => {} });
    assert.equal(r.ok, true);
    assert.equal(calls(k), 2);
  }
});
test("429（スマレジの回数の上限）は、200でも失敗にする。中身はログに出さない", async () => {
  for (const extra of [{ errors: ["staff 999 2026-12: Error: smaregi API error (staff 999 2026-12): 429 too many"] }, { supplementFirstError: "staff 999 2026-12: Error: results API 429" }]) {
    const lines = [];
    const k = fake((u, body) => (target(u, body) ? res(200, { ok: true, errorCount: 1, ...extra }) : okSync(u)));
    const r = await run({ ...base, fetchImpl: k.f, log: (l) => lines.push(l) });
    assert.equal(r.ok, false);
    assert.ok(!lines.join("\n").includes("999"));
  }
});
test("200でも ok:false は失敗。按分の失敗も失敗", async () => {
  const k = fake((u) => (u.includes("attendance-sync") ? res(200, { ok: false }) : res(500, null)));
  const r = await run({ ...base, fetchImpl: k.f, log: () => {} });
  assert.equal(r.ok, false);
  assert.ok(r.failed.some((x) => x.includes("按分")));
});
test("試し(dry_run)は dry_run:true を付け、按分を呼ばない", async () => {
  const k = fake(okSync);
  const r = await run({ ...base, env: { SR_KEY: "k", DRY_RUN: "true", DATE_FROM: "2026-11-01", DATE_TO: "2026-11-30" }, fetchImpl: k.f, log: () => {} });
  assert.equal(r.ok, true);
  assert.ok(k.seen.every((x) => x.body.dry_run === true && x.url.includes("attendance-sync")));
});
test("日付のまちがいは始める前に止める", async () => {
  await assert.rejects(() => run({ ...base, env: { SR_KEY: "k", DATE_FROM: "2026-12-10", DATE_TO: "2026-12-01" }, fetchImpl: fake(okSync).f, log: () => {} }));
  await assert.rejects(() => run({ ...base, env: { SR_KEY: "k", DATE_FROM: "2026-13-01" }, fetchImpl: fake(okSync).f, log: () => {} }));
});
test("日次取込の流れから取り直しと全文ログが無くなり、新しい流れは失敗時に通知する", () => {
  const a = fs.readFileSync(new URL("../.github/workflows/smaregi-attendance-sync.yml", import.meta.url), "utf8");
  assert.ok(!/当月再取込|月またぎ再取込はスキップ|labor_cost_apply_payroll/.test(a));
  assert.ok(!/^\s*echo "\$BODY_TEXT"\s*$/m.test(a));
  const b = fs.readFileSync(new URL("../.github/workflows/smaregi-attendance-resync.yml", import.meta.url), "utf8");
  assert.ok(/if: failure\(\)/.test(b) && /hq\.dev_system/.test(b) && /set -o pipefail/.test(b));
});
