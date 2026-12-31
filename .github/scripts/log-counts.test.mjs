import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize } from "./log-counts.mjs";

test("氏名・ID・金額は出さず、件数だけを出す", () => {
  const out = summarize(JSON.stringify({ ok: true, year: 2026, month: 12, syncedCount: 1, synced: [{ name: "山田 太郎", staffId: "99", totalAllowance: 123456 }], errorCount: 1, errors: ["staff 99 失敗"], mismatchCount: 0, totalDiff: 98765, note: "山田" }));
  assert.equal(out, "ok=true year=2026 month=12 syncedCount=1 synced=1件 errorCount=1 errors=1件 mismatchCount=0");
});
test("エラー文は出さない", () => {
  assert.equal(summarize(JSON.stringify({ ok: false, error: "staff 99 山田" })), "ok=false error=あり（中身はログに出しません。担当が確認します）");
});
test("JSONでない応答は中身を出さない", () => {
  assert.match(summarize("<html>山田</html>"), /^応答がJSONではありません/);
});
