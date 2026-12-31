// 自動照合の通知の決まり（2026-12-31 担当C）。同じ失敗・期日超過の通知は1日（日本時間）1回まで。
export const jstDayStartIso = (now = Date.now()) => new Date(Math.floor((now + 9 * 3600e3) / 86400e3) * 86400e3 - 9 * 3600e3).toISOString();

// 「同じ失敗」の見分け方: 「(401): 本文」のように毎回変わる本文は落とす
export const errorKey = (e: string) => String(e ?? "").replace(/(\(\d{3}\)):[\s\S]*$/, "$1");

// prevRuns = 今日の、これより前の実行。通知できた実行があるか、まだ知らせていない失敗はどれか
export function notifyPlan(prevRuns: { summary?: any }[], errors: string[]) {
  const sent = prevRuns.filter((r) => r?.summary?.notified === true);
  const known = new Set(sent.flatMap((r) => (r.summary.errors ?? []).map(errorKey)));
  return { sentToday: sent.length > 0, newErrors: errors.filter((e) => !known.has(errorKey(e))) };
}

// 記録・通知に残す前に、秘密の値・アドレス・長い英数字を伏せる
export function maskSecrets(v: unknown, max = 300): string {
  let s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  s = String(s ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer ***")
    .replace(/(["']?(?:access_token|refresh_token|client_secret|client_id|secret|token|password|api_?key|authorization)["']?\s*[:=]\s*["']?)[^"'&,\s}]+/gi, "$1***")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "***@***")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "*.*.*.*")
    .replace(/[A-Za-z0-9_\-.]{32,}/g, "***");
  return s.length > max ? s.slice(0, max) + "…" : s;
}
