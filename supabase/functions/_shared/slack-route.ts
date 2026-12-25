// 通知の送り先を会社ごとに引く（SQL の slack_channel_for）。
// 行が無い・関数がまだ無い・呼び出しに失敗したときは、元のキーのまま送る（通知は止めない）。
// corpId は店が分からないときだけ使う（契約の会社）。
export async function channelFor(sb: any, base: string, storeId: string | null | undefined, corpId?: string | null): Promise<string> {
  try {
    const { data, error } = await sb.rpc("slack_channel_for", { p_base: base, p_store: storeId || null, p_corp: corpId ?? null });
    return !error && typeof data === "string" && data ? data : base;
  } catch (_) {
    return base;
  }
}
