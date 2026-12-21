// 店舗の「運営会社」を月ごとに引く（黒霧屋 新横浜の運営変更 2026-11-01・設計メモ_スマレジ複数契約対応 §7/§10）。
// 「使い分け」店舗(seisan_pl_categories_target)の経路判定（請求書の宛先法人＝運営法人ならPL直接・違えば精算書）は、
// これまで店舗マスタの stores.corporation_id（現在の1つの値）を使っていた。運営会社が時期で変わる店舗は、その月の運営会社で判定する。
// 安全のため、運営法人が時期で変わる店舗（運営関係の行に法人が2つ以上ある店舗）だけを対象にし、それ以外は従来どおり stores.corporation_id を使う。
// 2026-12-10: 運営会社が時期で変わる店舗（運営関係の行に法人が2つ以上）の「運営法人すべて」。この中の法人が払う請求書は、グループ内の委託元・委託先の関係なので、
// 精算書には入れずPL直接反映にする（社長指示: 黒霧屋 新横浜をLiveGateが払う場合）。それ以外の店舗は空（従来どおり）
// 2026-12-21（案）: ym（対象月）を渡すと、その月の月初より前に運営が終わった法人（旧運営法人）は集合から外す。
//   旧運営法人（例: 黒霧屋 新横浜の 2026-11 以降のトーホー）が払った請求書は、その月はもう運営していない会社の立替なので「グループ内の直接払い」にせず精算書へ回す。
//   ym を渡さなければ今日の日付で判定する（operatorCorpMap と同じ）。その月の運営法人と、これから運営する法人（例: 2026-10 のLiveGate）は残る＝12/10の決まりは変わらない。
export function activeOperatorSet(rels: any[], storeId: string, ym?: string | null): Set<string> {
  const mine = (rels ?? []).filter((r: any) => r.store_id === storeId);
  const all = new Set<string>(mine.map((r: any) => r.operator_entity_id as string));
  if (all.size < 2) return all;   // 外す前の数で「対象の店か」を決める（運営法人が1つなら従来どおり）
  const m = String(ym ?? "").slice(0, 7);
  const jstToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const monthStart = m ? `${m}-01` : jstToday;   // operatorCorpMap と同じ考え方（ym が無ければ今日）
  return new Set([...all].filter((c) => mine.some((r: any) => r.operator_entity_id === c && (!r.effective_to || r.effective_to >= monthStart))));
}
export async function operatorCorpSets(db: any, storeIds: string[], ym?: string | null): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!storeIds.length) return out;
  const { data: rels } = await db.from("store_operation_relations").select("store_id, operator_entity_id, effective_to")
    .in("store_id", storeIds).eq("operator_entity_type", "corporation");
  for (const sid of storeIds) {
    const all = new Set((rels ?? []).filter((r: any) => r.store_id === sid).map((r: any) => r.operator_entity_id as string));
    if (all.size >= 2) out.set(sid, activeOperatorSet(rels ?? [], sid, ym));   // 運営法人が2つ以上ある店舗だけが対象（従来どおり）
  }
  return out;
}
export async function operatorCorpMap(db: any, storeIds: string[], ym: string | null | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!storeIds.length) return out;
  const { data: rels } = await db.from("store_operation_relations").select("store_id, operator_entity_type, operator_entity_id, effective_from, effective_to")
    .in("store_id", storeIds).eq("operator_entity_type", "corporation");
  const jstToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const m = String(ym ?? "").slice(0, 7);
  const monthStart = m ? `${m}-01` : jstToday;
  const monthEnd = m ? new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10) : jstToday;
  for (const sid of storeIds) {
    const rs = (rels ?? []).filter((r: any) => r.store_id === sid);
    if (new Set(rs.map((r: any) => r.operator_entity_id)).size < 2) continue;   // 運営法人が変わらない店舗は従来どおり（storesの法人）
    const hit = rs.filter((r: any) => r.effective_from <= monthEnd && (!r.effective_to || r.effective_to >= monthStart)).sort((a: any, b: any) => (a.effective_from < b.effective_from ? 1 : -1))[0];
    if (hit) out.set(sid, hit.operator_entity_id);
  }
  return out;
}
