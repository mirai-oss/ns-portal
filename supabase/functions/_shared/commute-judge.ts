// 通勤経路の候補の読み取りと「仮の判定」（Phase 2・2026-11-10）。EF commute-route から使う。純粋関数＝単体テスト可能。
// ルール（数値）は app_settings.commute_rules。AI が運賃を推測して金額を決めることはしない（金額は API の応答だけ）。最安だけで否認しない（最終判断は人）。
// 2026-11-10 実 API で確認: Line.Type は "train" / "walk" の文字列か、{text:"bus",detail:"local"}・{text:"train",detail:"shinkansen"} のオブジェクト。
//   新幹線・特急は運賃（FareSummary）とは別に料金（ChargeSummary）が付く → 「運賃だけ」で最安と誤判定しないよう、既定では新幹線・特急の経路を候補から外す（allow_express=false）
// 2026-11-10 会社ルール（中山さん回答）: 運賃は IC／新幹線なし／バスは原則不可（例外のみ個別に許可）／1 日上限 500 円（往復）が基本。超える人は個別に「定期代支給」か「全額支給」／定期と実費は安い方
export type Rules = { max_extra_minutes: number; max_transfers: number; max_walk_m: number; tolerance_yen: number; tolerance_pct: number; bus_needs_review: boolean; allow_express?: boolean; pref_order?: string[]; use_address_lookup?: boolean;
  fare_type?: "ic" | "ticket"; allow_bus?: boolean; daily_cap_round_yen?: number };
export type Candidate = { index: number; summary: string; fare: number | null; round: number | null; time_min: number | null; transfers: number | null; walk_min: number | null; uses_bus: boolean; teiki1: number | null; teiki3: number | null; teiki6: number | null; charge?: number | null; uses_express?: boolean; cost?: number | null };
export const DEFAULT_RULES: Rules = { max_extra_minutes: 15, max_transfers: 2, max_walk_m: 1500, tolerance_yen: 100, tolerance_pct: 20, bus_needs_review: true, allow_express: false, pref_order: ["東京都", "神奈川県", "埼玉県", "千葉県"], use_address_lookup: false, fare_type: "ic", allow_bus: false, daily_cap_round_yen: 500 };
// 駅すぱあとの探索条件（/toolbox/course/condition で生成した値。2026-11-10 取得）: 新幹線・特急・飛行機・船・ライナー・高速/深夜バスは使わない。IC／切符、路線バスの可否で 4 通り
export const EKI_CONDITION = {
  ic_nobus: "T11211111113191:F332112112000010:A23121141:", ic_bus: "T11211132113191:F332112112000010:A23121141:",
  ticket_nobus: "T11211111113191:F332112212000010:A23121141:", ticket_bus: "T11211132113191:F332112212000010:A23121141:",
} as const;
export const conditionFor = (rules: Rules, busAllowed: boolean): string => EKI_CONDITION[`${rules.fare_type === "ticket" ? "ticket" : "ic"}_${busAllowed ? "bus" : "nobus"}` as keyof typeof EKI_CONDITION];
const lineType = (l: any): { text: string; detail: string } => { const t = l?.Type ?? l?.type; return typeof t === "object" && t !== null ? { text: String(t.text ?? "").toLowerCase(), detail: String(t.detail ?? "").toLowerCase() } : { text: String(t ?? "").toLowerCase(), detail: "" }; };

export const arr = (x: unknown): any[] => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);
export const num = (x: unknown): number | null => (x === undefined || x === null || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);

/** 駅すぱあとの Course 配列 → 候補の一覧（応答の形は XML 由来で単数/配列が揺れるため arr() で吸収） */
export function parseCourses(resultSet: any): Candidate[] {
  return arr(resultSet?.Course).map((c: any, i: number) => {
    const route = c?.Route ?? {};
    const lines = arr(route.Line);
    const points = arr(route.Point);
    const names = points.map((p: any) => p?.Station?.Name ?? p?.Name ?? "").filter(Boolean);
    const lineNames = lines.map((l: any) => l?.Name ?? "").filter(Boolean);
    const usesBus = lines.some((l: any) => lineType(l).text === "bus" || /バス/.test(String(l?.Name ?? "")));
    const usesExpress = lines.some((l: any) => { const t = lineType(l); return ["shinkansen", "limitedexpress", "liner", "sleeper"].includes(t.detail) || t.text === "plane" || t.text === "ship" || /新幹線|特急/.test(String(l?.Name ?? "")); });
    const prices = arr(c?.Price);
    const fare = prices.find((p: any) => p?.kind === "FareSummary") ?? prices.find((p: any) => p?.kind === "Fare");
    const charge = num((prices.find((p: any) => p?.kind === "ChargeSummary") ?? prices.find((p: any) => p?.kind === "Charge"))?.Oneway);
    const teiki = (k: string) => { const p = prices.find((x: any) => x?.kind === k + "Summary") ?? prices.find((x: any) => x?.kind === k); return num(p?.Oneway); };
    const timeOnBoard = num(route.timeOnBoard), timeWalk = num(route.timeWalk), timeOther = num(route.timeOther);
    const total = timeOnBoard === null && timeWalk === null && timeOther === null ? null : (timeOnBoard ?? 0) + (timeWalk ?? 0) + (timeOther ?? 0);
    const summary = names.length ? names.join("→") + (lineNames.length ? `（${lineNames.join("・")}）` : "") : lineNames.join("・");
    const f = num(fare?.Oneway);
    return { index: i, summary: summary.slice(0, 160), fare: f, round: num(fare?.Round), time_min: total, transfers: num(route.transferCount), walk_min: timeWalk, uses_bus: usesBus, teiki1: teiki("Teiki1"), teiki3: teiki("Teiki3"), teiki6: teiki("Teiki6"),
      charge, uses_express: usesExpress, cost: f === null ? null : f + (charge ?? 0) };
  });
}

/** 仮の判定（数値は app_settings.commute_rules）。最安だけで否認しない＝結果は人が見る */
export function judge(cands: Candidate[], claimed: number | null, rules: Rules): { judgement: string; reasons: string[]; reasonable: Candidate[]; computed: Candidate | null } {
  // 会社ルール: 新幹線・特急（別料金）は既定で候補にしない。許可する設定のときは 運賃＋料金 を比較額にする
  const usable = cands.filter((c) => c.fare !== null && (rules.allow_express === true || !c.uses_express));
  const withFare = rules.allow_express === true ? usable.map((c) => ({ ...c, fare: c.cost ?? c.fare })) : usable;
  if (!withFare.length) return { judgement: "search_failed", reasons: [cands.some((c) => c.fare !== null) ? "新幹線・特急を使わない経路が見つかりませんでした（会社ルール: 別料金の列車は対象外）" : "運賃つきの経路が取れませんでした"], reasonable: [], computed: null };
  const minTime = Math.min(...withFare.map((c) => c.time_min ?? Infinity));
  const walkMax = rules.max_walk_m / 80; // 徒歩 80m/分 で分に換算
  let reasonable = withFare.filter((c) => (c.time_min === null || !Number.isFinite(minTime) || c.time_min <= minTime + rules.max_extra_minutes) && (c.transfers === null || c.transfers <= rules.max_transfers) && (c.walk_min === null || c.walk_min <= walkMax));
  const reasons: string[] = [];
  if (!reasonable.length) { reasonable = [withFare.reduce((a, b) => ((a.time_min ?? 1e9) <= (b.time_min ?? 1e9) ? a : b))]; reasons.push("条件（最速＋15分・乗換2回・徒歩1.5km）に合う経路が無いため最速の経路だけを候補にしました"); }
  const computed = reasonable.reduce((a, b) => ((a.fare ?? 1e9) <= (b.fare ?? 1e9) ? a : b));
  const maxFare = Math.max(...reasonable.map((c) => c.fare ?? 0));
  const tol = Math.max(rules.tolerance_yen, Math.round(maxFare * rules.tolerance_pct / 100));
  let judgement = "hq_review";
  if (claimed === null || claimed === undefined) { judgement = "hq_review"; reasons.push("本人の申請額がありません"); }
  else if (claimed <= (computed.fare ?? 0)) { judgement = "auto_approvable"; reasons.push(`申請額 ${claimed} 円 ≦ 合理的経路の最安 ${computed.fare} 円`); }
  else if (claimed <= maxFare + tol) { judgement = "hq_review"; reasons.push(`申請額 ${claimed} 円 は候補の範囲内（最安 ${computed.fare}〜最高 ${maxFare} 円＋許容 ${tol} 円）`); }
  else if (claimed % 2 === 0 && claimed / 2 >= (computed.fare ?? 0) - tol && claimed / 2 <= maxFare + tol) {
    // 往復額を入れた疑い（2026-11-20）: 半分にすると候補の範囲内 → 本人に聞き直さず本部が確認する（自動承認はしない）
    judgement = "hq_review"; reasons.push(`申請額 ${claimed} 円 は往復の金額の可能性があります（片道に直すと ${claimed / 2} 円・候補の範囲内: 最安 ${computed.fare}〜最高 ${maxFare} 円）`);
  }
  else { judgement = "person_review"; reasons.push(`申請額 ${claimed} 円 が候補の最高 ${maxFare} 円＋許容 ${tol} 円 を超えています（本人に経路を確認）`); }
  // バスの扱い: 最安の合理的経路（＝申請額の比較相手）がバスを含むときだけ本部確認に回す（他の候補にバスがあっても自動承認可能のまま）
  if (rules.bus_needs_review && computed.uses_bus && judgement === "auto_approvable") { judgement = "hq_review"; reasons.push("最安の経路がバスを含むため本部確認"); }
  return { judgement, reasons, reasonable, computed };
}


// =============================================================
// 自動承認の判定（2026-11-09・設計検討 → 実装。★ 既定は OFF（記録だけ＝shadow）。有効化はユーザー承認後に app_settings.commute_rules.auto_approve.enabled=true）
//   方針（ユーザー指示）: 「API 算出額と会社規定が一致する通常申請だけ自動承認し、例外は本部確認」。
//   ここでは「条件を満たすか」を返すだけで、承認（RPC onboarding_commute_decide）は呼び出し側が enabled のときだけ行う。
//   金額は API の応答と本人の申請だけから決める（AI が運賃を推測しない）。否認は絶対に自動でしない（満たさなければ従来どおり人が見る）。
// =============================================================
// 通勤手段の表示名（nippo の入社フォームと同じ言い方。Slack・判定理由に英字のキーを出さない）
export const METHOD_JA: Record<string, string> = { train: "電車", train_bus: "電車＋バス", bus: "バス", bike: "自転車", walk: "徒歩", car: "車・バイク", other: "その他" };
export function methodJa(m: string | null | undefined): string { return m ? (METHOD_JA[m] ?? m) : ""; }
// 2026-11-30 社長指示: 本人の申請額が API の算出額より安いときは、申請額を採用する。自転車・徒歩で金額の記入が無いときは 0 円（支給なし）。
export const NO_FARE_METHODS = ["bike", "walk"];
export function effectiveClaim(method: string | null | undefined, claimed: number | null | undefined): number | null {
  if (claimed !== null && claimed !== undefined) return claimed;
  return method && NO_FARE_METHODS.includes(method) ? 0 : null;
}
/** 自転車・徒歩で 0 円（経路の検索が要らない） */
export const isNoFare = (method: string | null | undefined, claimed: number | null | undefined): boolean => !!method && NO_FARE_METHODS.includes(method) && effectiveClaim(method, claimed) === 0;

export type AutoRules = {
  enabled: boolean;            // true で実際に承認する（既定 false）
  shadow: boolean;             // true なら「もし有効なら自動承認したか」を記録だけする（既定 true）
  max_oneway_yen: number;      // 片道がこれを超えたら人が見る（既定 1,500 円）
  allow_bus: boolean;          // 最安の合理的経路がバスを含んでも可とするか（既定 false）
  allowed_methods: string[];   // 本人の通勤手段がこれ以外なら人が見る（既定 ['train']）
  require_home_station: boolean; // 本人の最寄り駅が登録されていること（住所からの推定経路は人が見る）
  require_exact_match: boolean;  // true なら 申請額 == 算出額 のときだけ。false なら 申請額 <= 算出額（既定 false）
};
export const DEFAULT_AUTO: AutoRules = { enabled: false, shadow: true, max_oneway_yen: 1500, allow_bus: false, allowed_methods: ["train"], require_home_station: true, require_exact_match: false };

export type AutoInput = { claimed: number | null; method: string | null; home_station_known: boolean; store_station_known: boolean };
export type AutoResult = { mode: "off" | "shadow" | "live"; eligible: boolean; fare: number | null; reasons: string[] };

/** 自動承認の条件判定（純粋関数）。eligible=true でも mode が live のときだけ呼び出し側が承認する */
export function autoJudge(j: { judgement: string; computed: Candidate | null; reasonable: Candidate[] }, input: AutoInput, auto: Partial<AutoRules> | null | undefined): AutoResult {
  const a: AutoRules = { ...DEFAULT_AUTO, ...(auto ?? {}) };
  const mode: AutoResult["mode"] = a.enabled ? "live" : a.shadow ? "shadow" : "off";
  const no: string[] = [];
  if (j.judgement !== "auto_approvable") no.push(`仮判定が「自動承認できます」ではない（${j.judgement}）`);
  if (input.claimed === null || input.claimed === undefined) no.push("本人の申請額がない");
  if (!j.computed || j.computed.fare === null) no.push("API の算出額がない");
  if (j.computed && j.computed.fare !== null && input.claimed !== null && input.claimed !== undefined) {
    if (a.require_exact_match ? input.claimed !== j.computed.fare : input.claimed > j.computed.fare) no.push(`申請額 ${input.claimed} 円 が算出額 ${j.computed.fare} 円 と${a.require_exact_match ? "一致しない" : "合わない（申請額が上回る）"}`);
    if (j.computed.fare > a.max_oneway_yen) no.push(`片道 ${j.computed.fare} 円 が上限 ${a.max_oneway_yen} 円 を超える`);
    if (j.computed.uses_bus && !a.allow_bus) no.push("最安の経路がバスを含む");
  }
  if (input.method && !a.allowed_methods.includes(input.method)) no.push(`通勤手段が ${methodJa(input.method)}（自動承認は ${a.allowed_methods.map(methodJa).join("/")} のみ）`);
  if (!input.method) no.push("通勤手段が未記入");
  if (a.require_home_station && !input.home_station_known) no.push("本人の最寄り駅が未登録（住所からの推定）");
  if (!input.store_station_known) no.push("店舗の最寄り駅が未登録");
  const claimed = input.claimed;
  if (mode !== "off" && isNoFare(input.method, claimed)) return { mode, eligible: true, fare: 0, reasons: [`通勤手段が ${methodJa(input.method)} のため交通費は 0 円（支給なし）`] };
  // 安い申請額の採用: 駅が分かって API の金額が出ていて、申請額がそれより安い（同額を含む）。通勤手段は問わない（バスは会社ルールで本部確認）
  const cheaper = claimed !== null && claimed !== undefined && !!j.computed && j.computed.fare !== null && claimed <= j.computed.fare && claimed <= a.max_oneway_yen
    && input.home_station_known && input.store_station_known && !(/bus/.test(String(input.method ?? "")) && !a.allow_bus) && !(j.computed.uses_bus && !a.allow_bus)
    && !!input.method && !a.require_exact_match && j.judgement === "auto_approvable";
  const eligible = (no.length === 0 || cheaper) && mode !== "off";
  const fare = eligible && claimed !== null && claimed !== undefined ? claimed : null;
  const reasons = eligible ? [`申請額 ${fare} 円 ≦ API 算出額 ${j.computed?.fare} 円のため、申請額を採用（通勤手段 ${methodJa(input.method)}）`] : no;
  return { mode, eligible, fare, reasons };
}

/** 本人の「最寄り駅」欄（自由記入）を駅名検索に使える形へ。例: "大口駅（JR横浜線）" → "大口"、"橋本駅（JR横浜線）／電車で40ほど" → "橋本"、"電車40分" → ""（駅名なし＝住所から探す） */
export function normalizeStationName(raw: unknown): string {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.split(/[／/、,・\n]/)[0].trim();                  // 複数書いてあれば先頭
  s = s.replace(/[（(][^）)]*[）)]/g, "").trim();           // （JR横浜線）などの括弧
  s = s.replace(/\s*(駅|えき)$/u, "").trim();              // 末尾の「駅」
  if (!s || /^\d/.test(s) || /^(電車|バス|徒歩|自転車|車|約|なし|無し|不明)/.test(s) || /\d+\s*分/.test(s) || s.length > 20) return "";
  return s;
}

// =============================================================
// 2026-11-10 実 API 対応: 駅の選び方・支給方法の目安
// =============================================================
/** 駅名検索（/station）の候補から 1 つ選ぶ。①駅名（括弧の都道府県を除く）が完全一致 ②優先する都道府県（会社のエリア）の順。該当が無ければ null（推測で先頭を使わない） */
export function pickStation(points: unknown, query: string, prefOrder: string[] = DEFAULT_RULES.pref_order ?? []): { code: string; name: string; prefecture: string | null; ambiguous: boolean; candidates: number } | null {
  const list = arr(points).map((p: any) => ({ code: String(p?.Station?.code ?? ""), name: String(p?.Station?.Name ?? ""), type: typeof p?.Station?.Type === "object" ? String(p?.Station?.Type?.text ?? "") : String(p?.Station?.Type ?? ""), prefecture: p?.Prefecture?.Name ? String(p.Prefecture.Name) : null }))
    .filter((p) => p.code && p.type !== "bus");
  if (!list.length) return null;
  const base = (n: string) => n.replace(/[（(][^）)]*[）)]/g, "").trim();
  const q = base(String(query ?? ""));
  const exact = list.filter((p) => base(p.name) === q);
  const pool = exact.length ? exact : list;
  const rank = (p: { prefecture: string | null }) => { const i = prefOrder.indexOf(p.prefecture ?? ""); return i < 0 ? 999 : i; };
  const sorted = [...pool].sort((a, b) => rank(a) - rank(b));
  const best = sorted[0];
  if (prefOrder.length && rank(best) === 999) return null;   // 会社のエリア外しか無い → 人が確認
  return { code: best.code, name: best.name, prefecture: best.prefecture, ambiguous: pool.length > 1, candidates: list.length };
}
/** 支給方法の目安（決めるのは本部）: 往復額と定期 1 か月を比べ、月に何日以上なら定期が安いかを返す */
export function payHint(c: Candidate | null): { round: number | null; teiki1: number | null; break_even_days: number | null; text: string } {
  const round = c?.round ?? (c?.fare != null ? c.fare * 2 : null); const teiki1 = c?.teiki1 ?? null;
  const be = round && teiki1 ? Math.ceil(teiki1 / round) : null;
  const yen = (n: number) => "¥" + n.toLocaleString("ja-JP");
  return { round, teiki1, break_even_days: be, text: round == null ? "" : `往復 ${yen(round)}${teiki1 != null ? `／定期 1 か月 ${yen(teiki1)}${be ? `（月 ${be} 日以上の出勤なら定期が安い）` : ""}` : ""}` };
}

// =============================================================
// 2026-11-10 支給額の計算（会社ルール・運用方針）。金額は API の運賃・定期代と設定値だけから出す（推測しない）
//   ★ 支給方法（policy）は本部が決めたものだけを使う。従業員は選べない。定期と実費の比較は「判断材料」として並べるだけで、安い方へ自動では切り替えない
//   policy: daily_cap＝基本（1 日上限 500 円・往復）／full＝全額支給／teiki＝定期代支給（どちらも本部の個別承認があるときだけ）
//   月額上限（スマレジの「交通費の上限（月額）」に入れる値）:
//     基本: アルバイト＝6,000 円／社員＝上限なし。定期代支給・全額支給＝標準上限（日額 500・月額 6,000）は適用しない。どの支給方法でも本部が個別に月額上限を設定できる
//   days: 出勤日数。自己申告ではなく、シフト（sf_shifts）と出勤実績（labor_cost_daily）から（DB 関数 commute_days_stats）
//   ※ 雇用契約・就業規則の交通費規定との整合は未確認（システムは規程の解釈をしない）
// =============================================================
export type PayPolicy = "daily_cap" | "full" | "teiki";
export type DaysStats = { this_month?: string; next_month?: string; last_month?: string; shift_days_this_month?: number | null; shift_days_next_month?: number | null; actual_days_last_month?: number | null; actual_days_3m?: number | null; actual_months_3m?: number | null } | null;
/** 日数ごとの比較（判断材料）: ①IC 実費総額 ②基本ルール適用後 ③定期代 ④差額 */
export type PayComparison = { basis: "shift" | "actual"; label: string; days: number; actual_total: number; basic_total: number; teiki1: number | null;
  diff_basic_vs_actual: number; diff_teiki_vs_actual: number | null; diff_teiki_vs_basic: number | null };
export type PayPlan = { policy: PayPolicy; klass: "AL" | "SHAIN"; round: number | null; cap: number; daily: number | null; over_cap: boolean; teiki1: number | null; teiki3: number | null; teiki6: number | null;
  monthly_cap: number | null; monthly_cap_source: "standard_al" | "none_shain" | "none_policy" | "individual"; standard_monthly_cap: number | null;
  break_even_days: number | null; comparisons: PayComparison[]; recommend: { pay_type: "per_day" | "monthly"; amount: number; reason: string } | null; text: string };
/** 月額上限の決め方（本部の個別設定 > 支給方法 > 雇用区分の標準） */
export function monthlyCapFor(policy: PayPolicy, klass: "AL" | "SHAIN", alCap: number | null, override: number | null | undefined): { cap: number | null; source: PayPlan["monthly_cap_source"]; standard: number | null } {
  const standard = klass === "AL" ? (alCap ?? null) : null;
  if (override !== null && override !== undefined && Number.isFinite(Number(override)) && Number(override) >= 0) return { cap: Math.round(Number(override)), source: "individual", standard };
  if (policy !== "daily_cap") return { cap: null, source: "none_policy", standard };
  return klass === "AL" ? { cap: standard, source: "standard_al", standard } : { cap: null, source: "none_shain", standard };
}
export function payPlan(c: Candidate | null, opts: { policy?: PayPolicy | null; cap?: number | null; stats?: DaysStats; klass?: "AL" | "SHAIN" | null; alCap?: number | null; monthlyCapOverride?: number | null } = {}): PayPlan {
  const policy: PayPolicy = (opts.policy ?? "daily_cap") as PayPolicy; const cap = Number(opts.cap ?? DEFAULT_RULES.daily_cap_round_yen ?? 500);
  const klass: "AL" | "SHAIN" = opts.klass === "SHAIN" ? "SHAIN" : "AL";
  const alCap = opts.alCap === undefined ? 6000 : opts.alCap;
  const mc = monthlyCapFor(policy, klass, alCap, opts.monthlyCapOverride);
  const round = c?.fare != null ? c.fare * 2 : null;   // IC は片道×2
  const teiki1 = c?.teiki1 ?? null, teiki3 = c?.teiki3 ?? null, teiki6 = c?.teiki6 ?? null;
  const yen = (n: number) => "¥" + n.toLocaleString("ja-JP");
  const signed = (n: number) => (n === 0 ? "±0" : (n > 0 ? "+" : "−") + yen(Math.abs(n)));
  const capText = mc.source === "individual" ? `${yen(mc.cap!)}（本部の個別設定）` : mc.source === "standard_al" ? (mc.cap != null ? `${yen(mc.cap)}（アルバイトの標準）` : "なし") : mc.source === "none_shain" ? "なし（社員の標準）" : "なし（定期代・全額支給は標準上限を適用しない）";
  const base = { policy, klass, round, cap, teiki1, teiki3, teiki6, monthly_cap: mc.cap, monthly_cap_source: mc.source, standard_monthly_cap: mc.standard };
  if (round === null) return { ...base, daily: null, over_cap: false, break_even_days: null, comparisons: [], recommend: null, text: "" };
  const over = round > cap;
  const basicDaily = Math.min(round, cap);                       // 基本ルールの 1 日額
  const daily = policy === "daily_cap" ? basicDaily : round;     // いまの支給方法での 1 日額
  const be = teiki1 != null && basicDaily > 0 ? Math.ceil(teiki1 / basicDaily) : null;
  const lines: string[] = [`IC 往復 ${yen(round)}（片道 ${yen(c!.fare!)}）`];
  // スマレジに入れる値の初期値は「本部が決めた支給方法」だけから作る（比較結果では変えない）
  let recommend: PayPlan["recommend"] = null;
  if (policy === "teiki") {
    if (teiki1 != null) { recommend = { pay_type: "monthly", amount: teiki1, reason: "定期代支給（本部が個別に承認）" }; lines.push(`支給方法: *定期代支給*（本部の個別承認）→ 月額 *${yen(teiki1)}*${teiki3 != null ? `（3 か月 ${yen(teiki3)}` : ""}${teiki6 != null ? `・6 か月 ${yen(teiki6)}）` : teiki3 != null ? "）" : ""}`); }
    else lines.push("支給方法: 定期代支給 → 定期代が取得できません（本部で確認）");
  } else if (policy === "full") {
    recommend = { pay_type: "per_day", amount: daily, reason: "全額支給（本部が個別に承認）" }; lines.push(`支給方法: *全額支給*（本部の個別承認）→ 1 日 *${yen(daily)}*`);
  } else {
    recommend = { pay_type: "per_day", amount: daily, reason: over ? `基本ルール（1 日上限 ${yen(cap)}）` : "基本ルール（1 日上限以内）" };
    lines.push(over ? `支給方法: 基本（1 日上限 ${yen(cap)}）→ 1 日 *${yen(daily)}*（往復は上限を ${yen(round - cap)} 超過）` : `支給方法: 基本（1 日上限 ${yen(cap)}）→ 1 日 *${yen(daily)}*（上限以内）`);
  }
  lines.push(`月額上限（スマレジに設定）: *${capText}*`);
  // 判断材料: ①IC 実費総額（往復×日数）②基本ルール適用後（1 日上限→雇用区分の標準の月額上限）③定期 1 か月 ④差額
  const comparisons: PayComparison[] = [];
  const st = opts.stats ?? null;
  const basicMonthly = (d: number) => { const x = basicDaily * d; return mc.standard != null ? Math.min(x, mc.standard) : x; };
  const add = (basis: "shift" | "actual", label: string, days: number | null | undefined) => {
    if (days == null || !(Number(days) > 0)) return;
    const d = Math.round(Number(days)); const actual = round * d; const basic = basicMonthly(d);
    comparisons.push({ basis, label, days: d, actual_total: actual, basic_total: basic, teiki1, diff_basic_vs_actual: basic - actual, diff_teiki_vs_actual: teiki1 != null ? teiki1 - actual : null, diff_teiki_vs_basic: teiki1 != null ? teiki1 - basic : null });
  };
  if (st) {
    add("shift", `シフト予定 ${st.next_month ?? "来月"}`, st.shift_days_next_month);
    add("shift", `シフト予定 ${st.this_month ?? "今月"}`, st.shift_days_this_month);
    add("actual", `勤怠実績 ${st.last_month ?? "先月"}`, st.actual_days_last_month);
    if (st.actual_months_3m && st.actual_days_3m) add("actual", "勤怠実績 直近 3 か月の平均", Math.round(Number(st.actual_days_3m) / Number(st.actual_months_3m)));
  }
  lines.push(`_判断材料_（① IC 実費総額／② 基本ルール適用後${mc.standard != null ? `・月額上限 ${yen(mc.standard)}` : ""}／③ 定期 1 か月${teiki1 != null ? ` ${yen(teiki1)}` : " 取得なし"}）`);
  for (const x of comparisons) {
    lines.push(`・${x.label} ${x.days} 日: ① ${yen(x.actual_total)} ／ ② ${yen(x.basic_total)}（①比 ${signed(x.diff_basic_vs_actual)}）${x.teiki1 != null ? ` ／ ③ ${yen(x.teiki1)}（①比 ${signed(x.diff_teiki_vs_actual!)}・②比 ${signed(x.diff_teiki_vs_basic!)}）` : ""}`);
  }
  if (!comparisons.length) lines.push("・シフト予定・勤怠実績がまだ無いため日数での比較はできません" + (be ? `（参考: 1 日 ${yen(basicDaily)} なら月 ${be} 日以上で定期の方が安い）` : ""));
  lines.push("※ 比較は判断材料です。支給方法は本部が「⚙️ 支給方法」で決めます（自動では変わりません）。雇用契約・就業規則との整合は未確認です");
  return { ...base, daily, over_cap: over, break_even_days: be, comparisons, recommend, text: lines.join("\n") };
}
