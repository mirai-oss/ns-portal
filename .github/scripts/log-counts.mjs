// Edge Function の応答を、件数だけにしてログへ出す。
// ★このリポジトリは公開。応答には氏名・スタッフID・金額が入ることがあるので、全文は出さない（2026-12-31 担当D）。
// 出すのは ok / 年月 / 件数（…Count と、配列の長さ）だけ。文字列の値は、エラー文も含めて出さない。
const NUMBER_KEYS = /(Count|^year$|^month$|^inserted$|^skipped$|^updated$|^marked$|^markedContracts$|^notified$|^totalLinked$|^rows_changed$)/;

export function summarize(text) {
  let j;
  try { j = JSON.parse(text); } catch { return "応答がJSONではありません（中身はログに出しません）"; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return "応答の形が違います（中身はログに出しません）";
  const out = [];
  for (const [k, v] of Object.entries(j)) {
    if (k === "ok" && typeof v === "boolean") out.push(`ok=${v}`);
    else if (typeof v === "number" && NUMBER_KEYS.test(k)) out.push(`${k}=${v}`);
    else if (Array.isArray(v)) out.push(`${k}=${v.length}件`);
  }
  if (j.error) out.push("error=あり（中身はログに出しません。担当が確認します）");
  return out.join(" ") || "件数の項目がありません";
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let d = "";
  process.stdin.on("data", (c) => (d += c)).on("end", () => console.log(summarize(d)));
}
