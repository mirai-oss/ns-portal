// invoices.html v238「給与仕訳の割り当て・下書きを会社ごとに」の画面側の試験。
// 実行: node --test test/payroll-journal-corp-ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../invoices.html", import.meta.url), "utf8");
function make(state, tenant) {
  const a = html.indexOf("function payrollSameTenant_("), b = html.indexOf("\n", html.indexOf("function payrollManualAssignmentFor("));
  const c = html.indexOf("function payrollDraftFor(");
  const src = html.slice(a, b) + "\n" + html.slice(c, html.indexOf("\n", c));
  return new Function("PAYROLL_STATE", "payrollTenantId", src + "\n; return { same: payrollSameTenant_, asg: payrollManualAssignmentFor, draft: payrollDraftFor };")(state, () => tenant);
}
test("割り当て: 兼務の人は、今開いている会社の行だけを使う", () => {
  const st = { assignments: [{ user_id: "u1", tenant_id: "default", template_id: "T1" }, { user_id: "u1", tenant_id: "livegate", template_id: "T2" }] };
  assert.equal(make(st, "livegate").asg("u1").template_id, "T2");
  assert.equal(make(st, "default").asg("u1").template_id, "T1");
  assert.equal(make(st, "sk").asg("u1"), undefined);
});
test("割り当て・下書き: 事業者の列が無い行（旧DB）は今までどおり使う", () => {
  const st = { assignments: [{ user_id: "u1", template_id: "T1" }], drafts: [{ user_id: "u1", template_id: "D1" }] };
  assert.equal(make(st, "livegate").asg("u1").template_id, "T1");
  assert.equal(make(st, "livegate").draft("u1").template_id, "D1");
});
test("下書き: 会社ごと", () => {
  const st = { drafts: [{ user_id: "u1", tenant_id: "default", template_id: "A" }, { user_id: "u1", tenant_id: "livegate", template_id: "B" }] };
  assert.equal(make(st, "livegate").draft("u1").template_id, "B");
  assert.equal(make(st, "default").draft("u1").template_id, "A");
});
test("下書きの保存・削除に事業者がつく", () => {
  assert.equal((html.match(/draftPayload=\{\s*user_id:[^}]*?tenant_id:payrollTenantId\(\)/g) || []).length, 2, "保存の2か所に事業者");
  assert.ok(/payroll_journal_drafts\?user_id=eq\.\$\{userId\}&year_month=eq\.\$\{PAYROLL_STATE\.yearMonth\}&tenant_id=eq\.\$\{payrollTenantId\(\)\}`,\{method:"DELETE"\}/.test(html), "削除は事業者で絞る");
  assert.ok(/const existing=PAYROLL_STATE\.drafts\.find\(d=>d\.user_id===userId&&payrollSameTenant_\(d\)\)/.test(html));
});
test("版: v238以降", () => { const m=html.match(/BUILD_TAG="[0-9-]+-v(\d+)"/); assert.ok(m && Number(m[1])>=238); });
