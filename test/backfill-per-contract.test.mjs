// smaregi-attendance-backfill-check の「契約ごとの取り込み印」の試験（Edge の本文を取り出して動かす）。
// 実行: node --test test/backfill-per-contract.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../supabase/functions/smaregi-attendance-backfill-check/index.ts", import.meta.url), "utf8");
const yml = fs.readFileSync(new URL("../.github/workflows/smaregi-attendance-backfill.yml", import.meta.url), "utf8");
const strip = (t) => t.replace(/: any(\[\])?/g, "").replace(/<[^>]*>\(\)/g, "()").replace(/\bconst /g, "var ").replace(/ as any\[\]/g, "");

test("同じ人・同じ契約の重なり（期間違い）は、1件にまとめる（開始日が最も早いもの）", () => {
  const a = src.indexOf("const linkMap"), b = src.indexOf("const links = [...linkMap.values()];") + "const links = [...linkMap.values()];".length;
  const run = new Function("linkRows", strip(src.slice(a, b)) + "\n return links;");
  const out = run([
    { user_id: "u1", contract_id: "A", effective_from: "2026-11-13" },
    { user_id: "u1", contract_id: "A", effective_from: "2026-11-09", effective_to: "2026-11-13" },
    { user_id: "u1", contract_id: "B", effective_from: "2026-12-01" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out.find((x) => x.contract_id === "A").effective_from, "2026-11-09");
});
test("契約ごとの印が無い組は『通知だけ』: 人の印の判定（pending）と、ワークフローの取り込みの合図は今までと同じ", () => {
  assert.ok(/const pending = all\.filter\(\(p: any\) => !doneSet\.has\(p\.user_id\)\);/.test(src), "人の印だけで pending を決める");
  assert.ok(/pendingCount: pending\.length/.test(src), "pendingCount は人の印の分だけ");
  assert.ok(/pendingContracts/.test(src) && /slackHq\(/.test(src), "契約の分は通知");
  assert.ok(!/pendingCount: pending\.length \+/.test(src), "契約の分を取り込みの合図に足さない");
});
test("通知の対象: 人の印はあるが、今日有効で、契約ごとの印が無い組だけ", () => {
  const end = "effective_from: l.effective_from }));";
  const a = src.indexOf("pendingContracts = links"), b = src.indexOf(end, a) + end.length;
  const body = "var doneC = new Set(doneCRows.map(r => `${r.user_id}|${r.contract_id}`)); var pendingContracts; " + strip(src.slice(a, b));
  const run = new Function("links", "doneSet", "today", "doneCRows", body + "\n return pendingContracts;");
  const links = [
    { user_id: "u1", contract_id: "A", effective_from: "2026-01-01" },
    { user_id: "u1", contract_id: "B", effective_from: "2026-12-01" },                         // 兼務の2社目（通知）
    { user_id: "u2", contract_id: "A", effective_from: "2026-01-01", effective_to: "2026-06-30" }, // 期限切れ
    { user_id: "u3", contract_id: "A", effective_from: "2027-01-01" },                         // まだ先
    { user_id: "u4", contract_id: "A", effective_from: "2026-12-20" },                         // 人の印が無い新しい人＝今までの動きに任せる
  ];
  const out = run(links, new Set(["u1", "u2", "u3"]), "2026-12-22", [{ user_id: "u1", contract_id: "A" }]);
  assert.deepEqual(out.map((x) => x.user_id + "|" + x.contract_id), ["u1|B"]);
});
test("mark: 今の表（人）と新しい表（人×契約・1組1件）に書き、失敗は500で返す", () => {
  assert.ok(/from\("sf_attendance_backfill_done"\)\.upsert\(rows, \{ onConflict: "user_id" \}\)/.test(src));
  assert.ok(/upsert\(links\.map\(toRow\), \{ onConflict: "user_id,contract_id" \}\)/.test(src), "linksは人×契約で1件にまとめたもの");
  assert.ok(/if \(ce\) return json\(\{ ok: false, error: ce\.message \}, 500\)/.test(src));
});
test("新しい表が無い・読めないときは perContract=false（通知もしない・今までどおり）", () => {
  assert.ok(/const perContract = !linkErr && !newDone\.error;/.test(src));
  assert.ok(/if \(perContract\) \{\s*const doneC/.test(src));
});
test("ワークフロー: 印の書き込みが失敗したら失敗で止める", () => {
  assert.ok(/HTTP_CODE" != "200"/.test(yml) && /grep -q '"ok":true'/.test(yml) && /exit 1/.test(yml.slice(yml.indexOf("完了マーク"))));
});
