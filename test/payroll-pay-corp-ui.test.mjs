// invoices.html の「兼務の支払方法を会社別に」(2026-12-22) の画面側の試験。DBが新旧どちらでも動くことを、作り物の通信で確かめる。
// 実行: node --test test/payroll-pay-corp-ui.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../invoices.html", import.meta.url), "utf8");
const a = html.indexOf("function payrollMonthMethodsMap_(");
const b = html.indexOf("\n", html.indexOf("async function payrollPaymentChangeCall_(") + 400);
assert.ok(a > 0 && b > a, "取り出す範囲が見つかりません");
// 関数2つの末尾まで取り出す
const end = html.indexOf("\nfunction ", html.indexOf("async function payrollPaymentChangeCall_(")) > 0 ? html.indexOf("\nfunction ", html.indexOf("async function payrollPaymentChangeCall_(")) : b;
const block = html.slice(a, end);
function make(authed, corpId) { return new Function("authed", "payrollCorpId", block + "\n; return { map: payrollMonthMethodsMap_, call: payrollPaymentChangeCall_ };")(authed, () => corpId); }

test("一覧: 会社の列が付いた新DB → 今開いている会社の行だけ", () => {
  const t = make(null, "A");
  const m = t.map([{ user_id: "u1", method: "cash", corporation_id: "A" }, { user_id: "u1", method: "bank_transfer", corporation_id: "B" }, { user_id: "u2", method: "bank_transfer", corporation_id: "B" }], "A");
  assert.deepEqual(m, { u1: "cash" });
  assert.deepEqual(t.map([{ user_id: "u1", method: "cash", corporation_id: "A" }, { user_id: "u1", method: "bank_transfer", corporation_id: "B" }], "B"), { u1: "bank_transfer" });
});
test("一覧: 会社の列が無い旧DB → 今までどおり人ごと", () => {
  const t = make(null, "A");
  assert.deepEqual(t.map([{ user_id: "u1", method: "cash" }, { user_id: "u2", method: "bank_transfer" }], "A"), { u1: "cash", u2: "bank_transfer" });
});
test("一覧: 会社の列があるのに会社の番号が取れないとき → 一覧を作らず止める（兼務の2行のどちらかを不定に使わない）", () => {
  const t = make(null, null);
  assert.throws(() => t.map([{ user_id: "u1", method: "cash", corporation_id: "A" }, { user_id: "u1", method: "bank_transfer", corporation_id: "B" }], null), /会社の番号が取れない/);
});
test("一覧: 会社の列が無い旧DBは、会社の番号が取れなくても今までどおり", () => {
  const t = make(null, null);
  assert.deepEqual(t.map([{ user_id: "u1", method: "cash" }], null), { u1: "cash" });
});
test("画面の呼び出し側: 一覧が作れないときは一覧なしにして画面を続ける（組み立ての関数で）", () => {
  const f = html.indexOf("function payrollBuildMonthMethods_(){");
  assert.ok(f > 0 && /catch\(e\)\{[^}]*PAYROLL_STATE\.monthMethods=null/.test(html.slice(f, f + 600)));
});
test("変更: 新DB → 会社つきで1回だけ呼ぶ", async () => {
  const calls = [];
  const t = make(async (p, o) => { calls.push(JSON.parse(o.body)); return { ok: true, status: 200, body: { ok: true } }; }, "A");
  const r = await t.call("u1", "2026-12", "cash", true);
  assert.equal(calls.length, 1); assert.equal(calls[0].p_corp_id, "A"); assert.equal(calls[0].p_method, "cash"); assert.equal(calls[0].p_set_default, true); assert.ok(r.ok);
});
test("変更: 旧DB（会社を受け取れず404）→ 会社なしでもう一度。それで通れば成功", async () => {
  const calls = [];
  const t = make(async (p, o) => { const b = JSON.parse(o.body); calls.push(b); return "p_corp_id" in b ? { ok: false, status: 404, body: {} } : { ok: true, status: 200, body: { ok: true } }; }, "A");
  const r = await t.call("u1", "2026-12", "cash", true);
  assert.equal(calls.length, 2); assert.ok(!("p_corp_id" in calls[1])); assert.ok(r.ok);
});
test("変更: 関数そのものが無い（どちらも404）→ 404をそのまま返す（呼び出し元の従来の逃げ道へ）", async () => {
  const t = make(async () => ({ ok: false, status: 404, body: {} }), "A");
  const r = await t.call("u1", "2026-12", "cash", true);
  assert.equal(r.status, 404);
});
test("変更: 会社の業務エラー（確定済み など 400）は、やり直さずそのまま返す", async () => {
  const calls = [];
  const t = make(async (p, o) => { calls.push(1); return { ok: false, status: 400, body: { message: "2026-11分は給料が確定済みです" } }; }, "A");
  const r = await t.call("u1", "2026-11", "cash", true);
  assert.equal(calls.length, 1); assert.equal(r.status, 400);
});
test("変更: 会社が分からないとき（法人の読み込み前）は、会社なしで1回（今までと同じ）", async () => {
  const calls = [];
  const t = make(async (p, o) => { calls.push(JSON.parse(o.body)); return { ok: true, status: 200, body: {} }; }, null);
  await t.call("u1", "2026-12", "bank_transfer", false);
  assert.equal(calls.length, 1); assert.ok(!("p_corp_id" in calls[0])); assert.equal(calls[0].p_set_default, false);
});

// ---- 2026-12-22（設計役の指摘）会社の番号が取れないときは「黙って初期値に戻る」のではなく、赤い表示を出して、振込データの出力と給料確定を止める ----
test("一覧が作れないときの止め: 印の付いた例外になる（呼び出し側が印を覚えられる）", () => {
  const t = make(null, null);
  try { t.map([{ user_id: "u1", method: "cash", corporation_id: "A" }], null); assert.fail("止まるはず"); }
  catch (e) { assert.equal(e.methodsStopped, true); }
});
test("一覧の組み立て: 止めの印は、会社の番号が取れない件でだけ付く・次の組み立てで一度消える", () => {
  const f = html.indexOf("function payrollBuildMonthMethods_(){");
  const g = html.indexOf("\nasync function payrollPaymentChangeCall_(", f);
  const mk = (state, corpId) => new Function("PAYROLL_STATE", "payrollCorpId", "payrollMonthMethodsMap_",
    html.slice(html.indexOf("function payrollMonthMethodsMap_("), html.indexOf("\n}\n", html.indexOf("function payrollMonthMethodsMap_(")) + 3) + "\n" + html.slice(f, g) + "\n; return payrollBuildMonthMethods_;")(state, () => corpId);
  // 会社の列あり＋会社の番号なし → 止める
  let st = { monthMethodsRaw: [{ user_id: "u1", method: "cash", corporation_id: "A" }, { user_id: "u1", method: "bank_transfer", corporation_id: "B" }], monthMethodsStopped: "古い" };
  mk(st, null)(); assert.ok(st.monthMethodsStopped && st.monthMethods === null);
  // 会社の番号あり → 作れる・止めの印は消える
  mk(st, "B")(); assert.equal(st.monthMethodsStopped, null); assert.deepEqual(st.monthMethods, { u1: "bank_transfer" });
  // 取得に失敗（raw が null）→ 一覧なし・止めない（今までどおり）
  st = { monthMethodsRaw: null }; mk(st, null)(); assert.equal(st.monthMethods, null); assert.equal(st.monthMethodsStopped, null);
  // 旧DB（会社の列なし）で会社の番号なし → 止めない
  st = { monthMethodsRaw: [{ user_id: "u1", method: "cash" }] }; mk(st, null)(); assert.deepEqual(st.monthMethods, { u1: "cash" }); assert.equal(st.monthMethodsStopped, null);
});
test("読み込みの順番（v235の不具合の再発防止）: 一覧の組み立ては、法人の一覧を読んだあと・契約の行の絞り込みの前", () => {
  const load = html.indexOf("async function payrollLoad(){");
  const fetchI = html.indexOf('"/rest/v1/rpc/payroll_month_methods"', load);
  const corpsI = html.indexOf("PAYROLL_STATE.corporations=(b.ok", load);
  const buildI = html.indexOf("payrollBuildMonthMethods_();", load);
  assert.ok(load > 0 && fetchI > 0 && corpsI > 0 && buildI > 0);
  assert.ok(fetchI < corpsI, "取得は法人の一覧より前でよい（取得だけ）");
  assert.ok(buildI > corpsI, "組み立ては法人の一覧を読んだあと");
  const seg = html.slice(fetchI - 200, fetchI + 500);
  assert.ok(!/payrollMonthMethodsMap_\(/.test(seg), "取得の場所で組み立てない");
});
test("画面: 赤い表示が出る（注意の欄の先頭）", () => {
  const f = html.indexOf("function payrollMethodsStoppedHtml_(");
  assert.ok(f > 0);
  const a = html.indexOf("function payrollAttentionHtml(){");
  assert.ok(/if\(PAYROLL_STATE\.monthMethodsStopped\) return payrollMethodsStoppedHtml_\(\);/.test(html.slice(a, a + 200)));
  const g = new Function(html.slice(f, html.indexOf("\n}\n", f) + 3) + "\n; return payrollMethodsStoppedHtml_;")();
  const out = g(); assert.ok(out.includes("🚨") && out.includes("振込データの出力と給料確定は止めています"));
});
test("画面: 振込データの出力と給料確定が、止めの印で押せない・動かない", () => {
  const x = html.indexOf("async function payrollExportCsv(){");
  assert.ok(/monthMethodsStopped\)\{ msg\.textContent=PAYROLL_METHODS_STOPPED_MSG; return; \}/.test(html.slice(x, x + 400)), "出力の入口で止める");
  const fz = html.indexOf('querySelectorAll("[data-payroll-finalize]").forEach(el=>el.onclick=async()=>{');
  assert.ok(/monthMethodsStopped\)\{ alert\(PAYROLL_METHODS_STOPPED_MSG\); return; \}/.test(html.slice(fz, fz + 300)), "確定の入口で止める");
  assert.ok(html.includes('fin.disabled=!!PAYROLL_STATE.monthMethodsStopped'), "未確定のとき、確定ボタンを有効にしない");
  assert.ok(/if\(PAYROLL_STATE\.monthMethodsStopped\)\{ const be=\$\("payroll-csv-export"\);[^]*?be\.disabled=true;[^]*?\[data-payroll-finalize\][^]*?el\.disabled=true;/.test(html), "出力ボタンと確定ボタンを押せなくする");
});

// ---- v237: 口座の画面は、今の会社で効いている支払方法で表示・「変わったか」を判定する ----
function makeEff(state) {
  const src = html.slice(html.indexOf("function payrollBankMaster("), html.indexOf("\n// 2026-11-23: 支払方法は「その月の記録」"));
  return new Function("PAYROLL_STATE", src + "\n; return { eff: payrollEffectiveMethod_ };")(state).eff;
}
test("口座の画面: 会社別の初期値（一覧の行）があればそれ、無ければ人ごとの初期値", () => {
  const st = { bankAccounts: [{ user_id: "u1", payment_method: "bank_transfer" }, { user_id: "u2", payment_method: "cash" }], monthMethods: { u1: "cash" } };
  const eff = makeEff(st);
  assert.equal(eff("u1"), "cash");        // 会社で現金 → 人ごとは振込でも、この会社は現金
  assert.equal(eff("u2"), "cash");        // 一覧に無い → 人ごと
  assert.equal(eff("u3"), null);
  st.monthMethods = null; assert.equal(eff("u1"), "bank_transfer");   // 一覧なし（旧DB）→ 人ごと
});
test("口座の画面: 保存の前に「変わったか」を、会社で効いている方法で判定し、変えないときは人ごとの初期値を書き換えない", () => {
  const i = html.indexOf("const methodChanged=");
  const seg = html.slice(i, i + 700);
  assert.ok(/payrollEffectiveMethod_\(userId\)\|\|curBank\.payment_method/.test(seg), "変わったかの判定が会社の方法を見ていない");
  assert.ok(/if\(!methodChanged&&curBank&&curBank\.payment_method\) payload\.payment_method=curBank\.payment_method/.test(seg), "変えないときに人ごとの初期値を書き換えてしまう");
  const o = html.indexOf("function payrollOpenBankModal(");
  assert.ok(/const method=payrollEffectiveMethod_\(userId\)\|\|bank\.payment_method/.test(html.slice(o, o + 1500)), "開いたときの表示が会社の方法でない");
});
test("版: v237以降", () => { const m=html.match(/BUILD_TAG="[0-9-]+-v(\d+)"/); assert.ok(m && Number(m[1])>=237); });
