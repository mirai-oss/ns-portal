// invoices.html の給与明細PDFの一覧取得（まとめて1回・失敗時は4つずつ・5分おぼえ）の試験（2026-12-17）。画面の部分を取り出して、作り物の通信で確かめる。
// 実行: node --test test/payroll-pdf-list.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../invoices.html", import.meta.url), "utf8");
const a = html.indexOf("const PAYROLL_PDF_CACHE=");
const b = html.indexOf("async function payrollListPdfFiles(");
assert.ok(a > 0 && b > a, "取り出す範囲が見つかりません");
const block = html.slice(a, b);
function make({ rpc, perUser }) {
  const calls = { rpc: 0, per: 0, maxPar: 0, par: 0 };
  const authed = async (path, opt) => { calls.rpc++; return rpc(JSON.parse(opt.body)); };
  const payrollListAllPdfFiles_ = async (id, ym) => { calls.per++; calls.par++; calls.maxPar = Math.max(calls.maxPar, calls.par); await new Promise((r) => setTimeout(r, 2)); calls.par--; return perUser(id, ym); };
  const f = new Function("authed", "payrollListAllPdfFiles_", block + "; return { map: payrollListPdfNamesMap_, clear: payrollPdfCacheClear_ };");
  return { ...f(authed, payrollListAllPdfFiles_), calls };
}
const ids = Array.from({ length: 87 }, (_, i) => `u${i}`);

test("まとめて1回: 87人でも問い合わせは1回・名前は並べ替わる・ファイルの無い人は空", async () => {
  const t = make({ rpc: (body) => ({ ok: true, body: [{ user_id: "u0", name: "2026-11_2.pdf" }, { user_id: "u0", name: "2026-11.pdf" }, { user_id: "u1", name: "u1/2026-11_101.pdf" }] }), perUser: () => { throw new Error("使わない"); } });
  const m = await t.map(ids, "2026-11");
  assert.equal(t.calls.rpc, 1); assert.equal(t.calls.per, 0);
  assert.deepEqual(m.get("u0"), ["2026-11.pdf", "2026-11_2.pdf"]);
  assert.deepEqual(m.get("u1"), ["2026-11_101.pdf"]);
  assert.deepEqual(m.get("u2"), []);
  assert.equal(m.size, 87);
});
test("5分おぼえる: 同じ月・同じ人たちは、2回目は問い合わせない。消すと取り直す。人が増えたら取り直す", async () => {
  const t = make({ rpc: () => ({ ok: true, body: [] }), perUser: () => [] });
  await t.map(ids, "2026-11"); await t.map(ids, "2026-11"); assert.equal(t.calls.rpc, 1);
  await t.map(ids.slice(0, 10), "2026-11"); assert.equal(t.calls.rpc, 1);
  await t.map([...ids, "new"], "2026-11"); assert.equal(t.calls.rpc, 2);
  t.clear(); await t.map(ids, "2026-11"); assert.equal(t.calls.rpc, 3);
  await t.map(ids, "2026-10"); assert.equal(t.calls.rpc, 4);
});
test("関数が使えないとき: 従来の1人ずつ・同時は4つまで・結果は同じ形", async () => {
  const t = make({ rpc: () => ({ ok: false, body: { message: "function does not exist" } }), perUser: (id) => (id === "u3" ? ["2026-11.pdf"] : []) });
  const m = await t.map(ids, "2026-11");
  assert.equal(t.calls.per, 87); assert.ok(t.calls.maxPar <= 4, "同時に " + t.calls.maxPar); assert.ok(t.calls.maxPar >= 2);
  assert.deepEqual(m.get("u3"), ["2026-11.pdf"]); assert.deepEqual(m.get("u4"), []);
});
test("通信が例外で落ちても、1人ずつに戻る／1人の失敗が全体を止めない", async () => {
  const t = make({ rpc: () => { throw new Error("network"); }, perUser: (id) => { if (id === "u5") throw new Error("x"); return []; } });
  const m = await t.map(ids, "2026-11");
  assert.equal(t.calls.per, 87); assert.deepEqual(m.get("u5"), []);
});
test("人がいないときは、何も問い合わせない", async () => {
  const t = make({ rpc: () => ({ ok: true, body: [] }), perUser: () => [] });
  const m = await t.map([], "2026-11"); assert.equal(t.calls.rpc, 0); assert.equal(m.size, 0);
});
test("画面側: 読み込みは1人ずつの Promise.all をやめ、アップロード・削除でおぼえ書きを消す", () => {
  assert.ok(!/Promise\.all\(PAYROLL_STATE\.rows\.map\(row=>payrollListPdfFiles/.test(html));
  assert.ok(/payrollListPdfNamesMap_\(PAYROLL_STATE\.rows\.map/.test(html));
  assert.equal((html.match(/payrollPdfCacheClear_\(\);/g) || []).length, 2);
});

test("見られない人（checked=false の行）は、「ファイルなし」ではなく unk に入る。見られる人は従来どおり", async () => {
  const t = make({ rpc: () => ({ ok: true, body: [{ user_id: "u0", name: "2026-11.pdf", checked: true }, { user_id: "u1", name: null, checked: false }] }), perUser: () => [] });
  const m = await t.map(["u0", "u1", "u2"], "2026-11");
  assert.deepEqual(m.get("u0"), ["2026-11.pdf"]);
  assert.deepEqual(m.get("u1"), []);
  assert.equal(m.unk.has("u1"), true); assert.equal(m.unk.has("u0"), false); assert.equal(m.unk.has("u2"), false);   // u2 は見られるがファイルが無い＝「なし」
});
