// 所属する会社によって、扱ってよい範囲を分ける（対象の人だけ。ほかの人は今までどおり）。
// DB の ext_scope_of（サーバー鍵専用）を読む。読めないときは例外にして、何も通さない。
// 関数そのものがまだ無いとき（DB の適用前・戻した後）は、社外の扱いをしない。
export type ExtScope = { external: boolean; storeIds: string[]; userIds: string[] };

// deno-lint-ignore no-explicit-any
export async function extScope(sb: any, uid: string): Promise<ExtScope> {
  const { data, error } = await sb.rpc("ext_scope_of", { p_user: uid });
  if (error?.code === "PGRST202") return { external: false, storeIds: [], userIds: [] };
  if (error || !data) throw new Error("所属の確認ができませんでした。もう一度お試しください");
  return { external: data.external === true, storeIds: data.store_ids ?? [], userIds: data.user_ids ?? [] };
}
