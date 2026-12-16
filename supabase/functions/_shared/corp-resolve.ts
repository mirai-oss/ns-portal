// 請求書の会社（法人）を「請求書に載っている宛名」で決める共通部品（2026-12-16・担当C）。
// 社長決定（12/15）: 宛名が正・固定費は基本N Style・宛名が無いときだけ仮置き。
// 決める順番: 人が入れた会社 → ログインした会社（インフォマート） → 宛名＝会社 → 取引先の標準（仮置き） → 決めない（none）。
// 宛名が店名のときは、固定費かどうかが分かる前（明細を読む前）なので、ここでは決めず「要確認」の印だけ付ける。
// 宛名と、取引先の標準・すでに入っている会社が食い違うときは、宛名を採用して「要確認」の印を付ける。

export type CorpTables = {
  corps: { id: string; name: string }[];
  corpAliases: { corporation_id: string; alias: string }[];
  stores: { id: string; name: string }[];
  storeAliases: { store_id: string; alias: string }[];
};
export type CorpSource = "manual" | "login" | "addressee" | "vendor_default" | "none";
export type CorpDecision = { corporationId: string | null; source: CorpSource; needsReview: boolean; reason: string };

// 全角半角・大文字小文字・法人格・「御中／様」・空白・ハイフン類をそろえる
export function normName(s: unknown): string {
  return String(s ?? "").normalize("NFKC").toLowerCase()
    .replace(/株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|\(有\)|\(合\)|\(同\)|㈱|㈲|㈳|\(株式\)/g, "")
    .replace(/御中|様/g, "")
    .replace(/[\s　()（）・\-‐ーー−－ー]/g, "");
}

// 名前が1つの相手にだけ当たるときだけ返す（複数に当たる・どれにも当たらないときは null）
function matchOne(name: string, entries: { id: string; key: string }[], minLen: number): string | null {
  const n = normName(name);
  if (!n) return null;
  const hit = new Set<string>();
  for (const e of entries) if (e.key && (e.key === n || (e.key.length >= minLen && n.includes(e.key)))) hit.add(e.id);
  return hit.size === 1 ? [...hit][0] : null;
}

// 会社・店舗の表を読む。どれか1つでも読めなかったときは「一致しない」と扱わず、エラーで止める（次の実行でやり直せる）
export async function loadCorpTables(db: any): Promise<CorpTables> {
  const [c, ca, s, sa] = await Promise.all([
    db.from("corporations").select("id, name"),
    db.from("corporation_aliases").select("corporation_id, alias").eq("is_active", true),
    db.from("stores").select("id, name"),
    db.from("store_aliases").select("store_id, alias"),
  ]);
  const bad = [["corporations", c], ["corporation_aliases", ca], ["stores", s], ["store_aliases", sa]].find(([, r]: any) => r.error || !Array.isArray(r.data));
  if (bad) throw new Error("会社・店舗の表を読めませんでした（" + bad[0] + "）: " + String((bad[1] as any).error?.message ?? "データなし").slice(0, 120));
  if (!c.data.length) throw new Error("会社の表が空です");
  return { corps: c.data, corpAliases: ca.data, stores: s.data, storeAliases: sa.data };
}

export function decideCorp(
  inp: { addressee?: string | null; vendorDefaultCorp?: string | null; presetCorp?: string | null; loginCorp?: string | null },
  t: CorpTables,
): CorpDecision {
  const addr = String(inp.addressee ?? "").trim();
  const vdef = inp.vendorDefaultCorp ?? null;
  const corpEntries = [...t.corps.map((c) => ({ id: c.id, key: normName(c.name) })), ...t.corpAliases.map((a) => ({ id: a.corporation_id, key: normName(a.alias) }))];
  const addrCorp = addr ? matchOne(addr, corpEntries, 3) : null;
  // 人が入れた会社・ログインした会社が最優先。宛名が別の会社を指しているときは、会社はそのままで「要確認」の印だけ付ける
  if (inp.presetCorp) return { corporationId: inp.presetCorp, source: "manual", needsReview: !!addrCorp && addrCorp !== inp.presetCorp, reason: addrCorp && addrCorp !== inp.presetCorp ? "人が入れた会社（宛名は別の会社）" : "人が入れた会社" };
  if (inp.loginCorp) return { corporationId: inp.loginCorp, source: "login", needsReview: !!addrCorp && addrCorp !== inp.loginCorp, reason: addrCorp && addrCorp !== inp.loginCorp ? "ログインした会社（宛名は別の会社）" : "ログインした会社" };
  if (addr) {
    if (addrCorp) return { corporationId: addrCorp, source: "addressee", needsReview: !!vdef && vdef !== addrCorp, reason: vdef && vdef !== addrCorp ? "宛名を採用（取引先の標準と違う）" : "宛名が会社名" };
    const storeEntries = [...t.stores.map((s) => ({ id: s.id, key: normName(s.name) })), ...t.storeAliases.map((a) => ({ id: a.store_id, key: normName(a.alias) }))];
    const sid = matchOne(addr, storeEntries, 3);
    if (sid) return { corporationId: vdef, source: vdef ? "vendor_default" : "none", needsReview: true, reason: "宛名が店名（固定費か分かる前なので要確認）" };
    return { corporationId: vdef, source: vdef ? "vendor_default" : "none", needsReview: true, reason: "宛名が会社にも店にも一致しない" };
  }
  if (vdef) return { corporationId: vdef, source: "vendor_default", needsReview: false, reason: "宛名なし→取引先の標準" };
  return { corporationId: null, source: "none", needsReview: false, reason: "宛名なし・取引先の標準もなし" };
}

// 請求書番号が、同じ書類の振込先の口座番号と同じなら、番号の読み間違い（2026-12 USENの二重の見逃しの原因）
export function invoiceNumberLooksLikeAccount(invoiceNumber: unknown, accountNumber: unknown): boolean {
  const a = String(invoiceNumber ?? "").normalize("NFKC").replace(/\D/g, "");
  const b = String(accountNumber ?? "").normalize("NFKC").replace(/\D/g, "");
  return a.length >= 5 && a === b;
}

// 二重の見つけ方（番号が合わなくても見逃さないための補助）: 相手の番号が空、または読み間違い（number_suspect／口座番号と同じ）のとき、
// 「取引先×支払期限×金額が同じ」なら同じ請求書の疑い。両方に正しい番号があって違うときは、二重にしない。
export function otherNumberIsUnreliable(other: { invoice_number?: unknown; auto_ocr?: any }): boolean {
  const n = String(other.invoice_number ?? "").trim();
  return !n || other.auto_ocr?.number_suspect === true || invoiceNumberLooksLikeAccount(n, other.auto_ocr?.bank_account_number);
}
