// 給与の仕訳を登録したときに自動作成される請求書の「会社」(2026-12-22)。今開いている会社を入れる（以前はトーホー固定で、LiveGateの給与もトーホーになっていた）。
// 実行: node --test test/payroll-invoice-corp-ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../invoices.html", import.meta.url), "utf8");
const c1 = html.indexOf("function payrollInvoiceCorpId_(");
assert.ok(c1 > 0, "取り出す範囲が見つかりません");
const c2 = html.indexOf("\n", c1);
const invBlock = html.slice(c1, c2);
function makeInv({ corpId, label, cache }) { return new Function("payrollCorpId", "payrollCorpDef_", "CORP_STORE_CACHE", invBlock + "\n; return payrollInvoiceCorpId_;")(() => corpId, () => ({ label }), cache); }
test("給与の請求書の会社: 会社の番号があればそれ（LiveGateの画面ならLiveGate）", () => {
  assert.equal(makeInv({ corpId: "LG", label: "LiveGate", cache: null })(), "LG");
  assert.equal(makeInv({ corpId: "TH", label: "トーホー", cache: null })(), "TH");
});
test("給与の請求書の会社: 番号が無ければ名前で引く・どちらも無ければ null（誤ってトーホーを入れない）", () => {
  const cache = { corporations: [{ id: "TH", name: "トーホー" }, { id: "LG", name: "LiveGate" }] };
  assert.equal(makeInv({ corpId: null, label: "LiveGate", cache })(), "LG");
  assert.equal(makeInv({ corpId: null, label: "LiveGate", cache: null })(), null);
  assert.equal(makeInv({ corpId: null, label: "LiveGate", cache: { corporations: [{ id: "TH", name: "トーホー" }] } })(), null);
});
test("画面の登録: トーホー固定の書き方が残っていない", () => {
  const i = html.indexOf("async function payrollRegisterCore(");
  const seg = html.slice(i, i + 9000);
  assert.ok(!/find\(c=>c\.name==="トーホー"\)/.test(seg), "トーホー固定が残っています");
  assert.ok(seg.includes("payrollInvoiceCorpId_()"));
});
