// 給与画面の分母: 支給額0円の人を、銀行振込の対象・口座未登録から外す（2026-12-17）。実行: node --test test/payroll-nopay-count.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../invoices.html", import.meta.url), "utf8");
const a = html.indexOf("function payrollNoPay_(");
const b = html.indexOf("function payrollKpiCounts(");
const c = html.indexOf("\n}\n", b) + 3;
assert.ok(a > 0 && b > a && c > b, "取り出す範囲が見つかりません");
const block = html.slice(a, c);
function make(banks, recs) {
  const payrollBankFor = (id) => banks[id] || null;
  const payrollRecordFor = (id) => recs[id] || null;
  const payrollAssignmentFor = () => null;
  return new Function("payrollBankFor", "payrollRecordFor", "payrollAssignmentFor", block + "; return { alerts: payrollAlertCounts, kpi: payrollKpiCounts, noPay: payrollNoPay_ };")(payrollBankFor, payrollRecordFor, payrollAssignmentFor);
}
// 54人: 53人は銀行振込（口座あり・仕訳登録済み・うち52人は振込済み）、1人は支給0円で口座なし
const rows = [];
const banks = {}, recs = {};
for (let i = 0; i < 53; i++) { const id = "u" + i; rows.push({ user_id: id, net_pay: 100000 }); banks[id] = { payment_method: "bank_transfer" }; recs[id] = { paid_at: i < 52 ? "x" : null }; }
rows.push({ user_id: "zero", net_pay: 0 });
test("支給0円で口座なしの人は、口座未登録に数えない・振込の対象に数えない", () => {
  const t = make(banks, recs);
  assert.equal(t.alerts(rows).bankMissing, 0);
  const k = t.kpi(rows);
  assert.equal(k.bankTotal.n, 53); assert.equal(k.paid.n, 52); assert.equal(k.registered.n, 1); assert.equal(k.prep.n, 0);
});
test("支給があって口座が無い人は、これまでどおり口座未登録に数える。現金の人は振込に数えない", () => {
  const rows2 = rows.concat([{ user_id: "nobank", net_pay: 50000 }, { user_id: "cash", net_pay: 30000 }]);
  const b2 = { ...banks, cash: { payment_method: "cash" } };
  const t = make(b2, recs);
  assert.equal(t.alerts(rows2).bankMissing, 1);
  const k = t.kpi(rows2);
  assert.equal(k.bankTotal.n, 54); assert.equal(k.cash.n, 1);   // 53 + 口座なし(支給あり)。現金は別
});
test("支給額が空(null)の人も、0円と同じ扱い", () => {
  const t = make({}, {});
  assert.equal(t.noPay({ net_pay: null }), true); assert.equal(t.noPay({ net_pay: "0" }), true); assert.equal(t.noPay({ net_pay: "1200" }), false);
});
