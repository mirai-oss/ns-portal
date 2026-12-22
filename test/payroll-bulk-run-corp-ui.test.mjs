// 給与の一括登録の記録に会社を残す (2026-12-22)。DBが新旧どちらでも、記録が弾かれて消えないことを確かめる。
// 実行: node --test test/payroll-bulk-run-corp-ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../invoices.html", import.meta.url), "utf8");
const a = html.indexOf("async function payrollSaveBulkRun_(");
assert.ok(a > 0, "取り出す範囲が見つかりません");
const b = html.indexOf("\n}\n", a) + 3;
const block = html.slice(a, b);
function make(authed, corpId) { return new Function("authed", "payrollCorpId", block + "\n; return payrollSaveBulkRun_;")(authed, () => corpId); }
const body = { year_month: "2026-12", total_count: 2, success_count: 2, failed: [], user_ids: ["u1", "u2"] };
test("新DB: 会社つきで1回だけ保存", async () => {
  const calls = []; const f = make(async (p, o) => { calls.push(JSON.parse(o.body)); return { ok: true }; }, "LG");
  await f(body); assert.equal(calls.length, 1); assert.equal(calls[0].corporation_id, "LG"); assert.equal(calls[0].total_count, 2);
});
test("旧DB（会社の列が無く弾かれる）: 会社なしでもう一度保存する", async () => {
  const calls = []; const f = make(async (p, o) => { const x = JSON.parse(o.body); calls.push(x); return "corporation_id" in x ? { ok: false, status: 400 } : { ok: true }; }, "LG");
  const r = await f(body); assert.equal(calls.length, 2); assert.ok(!("corporation_id" in calls[1])); assert.ok(r.ok);
});
test("会社が分からないとき: 会社なしで1回（今までと同じ）", async () => {
  const calls = []; const f = make(async (p, o) => { calls.push(JSON.parse(o.body)); return { ok: true }; }, null);
  await f(body); assert.equal(calls.length, 1); assert.ok(!("corporation_id" in calls[0]));
});
test("画面の一括登録は、この関数で記録を保存する", () => {
  assert.ok(html.includes("await payrollSaveBulkRun_(runBody);"));
  assert.ok(!/authed\("\/rest\/v1\/payroll_bulk_runs",\{method:"POST"/.test(html.slice(html.indexOf("const runBody="), html.indexOf("const runBody=") + 600)));
});
