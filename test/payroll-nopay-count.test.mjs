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
test("0円と分かる人だけ外す: null・空・数字でない・マイナスは「分からない」ので数に残す（払い漏れを隠さない）", () => {
  const t = make({}, {});
  assert.equal(t.noPay({ net_pay: 0 }), true); assert.equal(t.noPay({ net_pay: "0" }), true); assert.equal(t.noPay({ net_pay: "0.0" }), true);
  assert.equal(t.noPay({ net_pay: null }), false); assert.equal(t.noPay({}), false); assert.equal(t.noPay({ net_pay: "" }), false); assert.equal(t.noPay({ net_pay: "abc" }), false);
  assert.equal(t.noPay({ net_pay: -500 }), false); assert.equal(t.noPay({ net_pay: "1200" }), false);
});
test("null・マイナスの人は、口座が無ければ口座未登録に数え、振込の対象にも残る", () => {
  const rows3 = [{ user_id: "n1", net_pay: null }, { user_id: "m1", net_pay: -300 }, { user_id: "z", net_pay: 0 }];
  const t = make({}, {});
  assert.equal(t.alerts(rows3).bankMissing, 2);
  assert.equal(t.kpi(rows3).bankTotal.n, 2);
});
// 固めるボタンの処理（実物の文を取り出して、画面の部品は作り物にして動かす）
const f0 = html.indexOf('if(act==="freeze"){');
const f1 = html.indexOf("return payrollReconLoad(true);", f0);
assert.ok(f0 > 0 && f1 > f0, "固めるボタンの処理が見つかりません");
const freezeBody = html.slice(f0 + 'if(act==="freeze"){'.length, f1) + "return 'done';";
function runFreeze({ scheduleResp, scheduleThrows, typed }) {
  const calls = { rpc: 0, alerts: [], prompts: 0 };
  const authed = async (path) => {
    if (path.includes("payroll_transfer_schedule")) { if (scheduleThrows) throw new Error("timeout"); return scheduleResp; }
    if (path.includes("payroll_transfer_batch_freeze")) { calls.rpc++; return { ok: true, body: { ok: true, count: 53 } }; }
    return { ok: false, body: null };
  };
  const PAYROLL_STATE = { transferScheduledDate: null };
  const ui = {}; const ym = "2026-11", corpId = "c1", corpLabel = "トーホー";
  const prompt = () => { calls.prompts++; return typed; };
  const alert = (m) => calls.alerts.push(m); const confirm = () => true;
  const payrollReconErrText_ = () => "err"; const payrollReconLoad = async () => {};
  const fn = new Function("authed", "PAYROLL_STATE", "ui", "ym", "corpId", "corpLabel", "prompt", "alert", "confirm", "payrollReconErrText_", "payrollReconLoad", "return (async()=>{" + freezeBody + "})()");
  return fn(authed, PAYROLL_STATE, ui, ym, corpId, corpLabel, prompt, alert, confirm, payrollReconErrText_, payrollReconLoad).then((r) => ({ r, calls, PAYROLL_STATE }));
}
test("予定の表が読めなかった（通信・権限）→ 固めない・手入力の日付は通さない", async () => {
  const x = await runFreeze({ scheduleResp: { ok: false, body: null }, typed: "2026-12-15" });
  assert.equal(x.calls.rpc, 0); assert.equal(x.calls.prompts, 0); assert.match(x.calls.alerts[0], /予定日を確認できません/);
  const y = await runFreeze({ scheduleThrows: true, typed: "2026-12-15" });
  assert.equal(y.calls.rpc, 0); assert.match(y.calls.alerts[0], /予定日を確認できません/);
});
test("予定の表に行が無い（読めて、空）→ 従来どおり手入力で固められる", async () => {
  const x = await runFreeze({ scheduleResp: { ok: true, body: [] }, typed: "2026-12-15" });
  assert.equal(x.calls.rpc, 1); assert.equal(x.calls.alerts.length, 0);
});
test("予定の表の日付と同じ → 固める・違う日付 → 固めずに止める", async () => {
  const ok = await runFreeze({ scheduleResp: { ok: true, body: [{ scheduled_date: "2026-12-15" }] }, typed: "2026-12-15" });
  assert.equal(ok.calls.rpc, 1);
  const ng = await runFreeze({ scheduleResp: { ok: true, body: [{ scheduled_date: "2026-12-15" }] }, typed: "2026-12-14" });
  assert.equal(ng.calls.rpc, 0); assert.match(ng.calls.alerts[0], /違います/);
});
test("外した人数の1行と「要対応」の絞り込みが、カードの数と合う（0円の人は口座未登録に出ない）", () => {
  assert.match(html, /支給額が0円のため、振込・口座の数に入れていない人: \$\{noPayN\}名/);
  assert.match(html, /\$\{noPayN\?`/);   // 0名のときは出さない
  const q0 = html.indexOf("function payrollMatchesQuick(");
  assert.ok(html.slice(q0, q0 + 600).includes('(!b&&!payrollNoPay_(r))'));
});
