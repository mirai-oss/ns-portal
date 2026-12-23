// 物件の履歴の組み立て方（通信をしない＝テストできる）
export type Tenant = { id: string; place_id: string; store_id: string | null; label: string | null; corp_label: string | null; business_type: string | null; valid_from: string | null; valid_to: string | null; note: string | null; is_void: boolean };
export type Period = { store_id: string; name: string; from: string | null; to: string | null; sub?: string };
export type Seg = { lane: "tenant" | "corp" | "brand" | "operation" | "lease"; storeId: string | null; name: string; sub: string; from: string | null; to: string | null };
export type Change = { date: string; lane: Seg["lane"]; text: string };

// 2000-01-01 は「はじめから」の印
export const since = (d: string | null | undefined): string | null => !d || d <= "2000-01-01" ? null : d;
const LO = "0000-00-00", HI = "9999-99-99";
export const overlaps = (a: { from: string | null; to: string | null }, b: { from: string | null; to: string | null }) =>
  (a.from ?? LO) <= (b.to ?? HI) && (a.to ?? HI) >= (b.from ?? LO);
export function nextDay(d: string): string { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); }
export const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
export const coversDay = (t: { valid_from: string | null; valid_to: string | null }, d: string) => (t.valid_from ?? LO) <= d && (t.valid_to ?? HI) >= d;

const LANES: Seg["lane"][] = ["tenant", "corp", "brand", "operation", "lease"];
const WORD: Record<Seg["lane"], string> = { tenant: "店", corp: "会社", brand: "看板", operation: "運営の形", lease: "契約の会社" };

// 年表: 店の期間と、その店の会社などの期間を「この物件にいた間」だけに切りそろえる
export function timeline(tenants: Tenant[], storeName: (id: string) => string, periods: Partial<Record<Seg["lane"], Period[]>>): Seg[] {
  const live = tenants.filter((t) => !t.is_void);
  const segs: Seg[] = [];
  for (const t of live) {
    const stay = { from: since(t.valid_from), to: t.valid_to };
    const name = t.label || (t.store_id ? storeName(t.store_id) : "");
    segs.push({ lane: "tenant", storeId: t.store_id, name, sub: t.business_type ?? "", ...stay });
    if (!t.store_id) {
      if (t.corp_label) segs.push({ lane: "corp", storeId: null, name: t.corp_label, sub: name, ...stay });
      continue;
    }
    for (const lane of LANES.slice(1)) {
      for (const p of periods[lane] ?? []) {
        if (p.store_id !== t.store_id) continue;
        const r = { from: since(p.from), to: p.to };
        if (!overlaps(r, stay)) continue;
        segs.push({
          lane, storeId: t.store_id, name: p.name, sub: p.sub ?? "",
          from: (r.from ?? LO) > (stay.from ?? LO) ? r.from : stay.from,
          to: (r.to ?? HI) < (stay.to ?? HI) ? r.to : stay.to,
        });
      }
    }
  }
  return segs.sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane) || (a.from ?? LO).localeCompare(b.from ?? LO) || a.name.localeCompare(b.name));
}

// 「いつ何が変わったか」。前があるものだけを変化とする（記録が始まった日は変化ではない）
export function changes(segs: Seg[]): Change[] {
  const out = new Map<string, Change>();
  const put = (date: string, lane: Seg["lane"], text: string) => out.set(date + "|" + lane + "|" + text, { date, lane, text });
  for (const lane of LANES) {
    const xs = segs.filter((s) => s.lane === lane);
    // 店の入れ替わりは物件で、それ以外は同じ店の中で比べる
    const key = (s: Seg) => lane === "tenant" ? "" : String(s.storeId);
    for (const s of xs) {
      if (!s.from) continue;
      const before = xs.filter((p) => p !== s && key(p) === key(s) && p.to !== null && p.to < s.from!);
      if (!before.length) continue;
      const last = before.reduce((m, p) => p.to! > m ? p.to! : m, "");
      const olds = [...new Set(before.filter((p) => p.to === last).map((p) => p.name))];
      if (lane !== "brand" && olds.length === 1 && olds[0] === s.name && before.some((p) => p.to === last && p.sub === s.sub)) continue;
      put(s.from, lane, `${WORD[lane]}が変わりました: ${olds.join("・")} → ${s.name}`);
    }
    if (lane !== "tenant") continue;
    for (const s of xs) {
      if (!s.to) continue;
      const d = nextDay(s.to);
      if (!xs.some((n) => n !== s && n.from !== null && n.from >= d)) put(d, lane, `${s.name} がこの物件から出ました`);
    }
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date) || LANES.indexOf(a.lane) - LANES.indexOf(b.lane));
}

export type MonthRaw = { store_id: string; ym: string; sales: number | null; review_total: number | null; review_rating: number | null; review_inc: number | null; review_date: string | null };
export type AdRow = { ym: string; storeId: string; cost: number | null; netGroups: number | null; netPeople: number | null };
export type StoreMonth = { storeId: string; storeName: string; ym: string; partial: boolean; sales: number | null; netGroups: number | null; netPeople: number | null; cost: number | null; reviewTotal: number | null; rating: number | null; reviewInc: number | null };

// 記録が無いものは null のまま（0 と分ける）
export const sum = (xs: (number | string | null)[]): number | null => {
  const v = xs.filter((x) => x !== null && x !== undefined).map(Number);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
};
const n = (v: unknown) => v === null || v === undefined ? null : Number(v);

export function monthly(raw: MonthRaw[], adRows: AdRow[], tenants: Tenant[], storeName: (id: string) => string, from: string | null, to: string, thisMonth: string) {
  const byStore: StoreMonth[] = raw.map((m) => {
    const rows = adRows.filter((r) => r.storeId === m.store_id && r.ym === m.ym);
    const first = m.ym + "-01", last = new Date(Date.UTC(Number(m.ym.slice(0, 4)), Number(m.ym.slice(5)), 0)).toISOString().slice(0, 10);
    // 月の途中で出入りした月は、その店の1か月分まるごとの数字になる
    const whole = tenants.some((t) => !t.is_void && t.store_id === m.store_id && coversDay(t, first) && coversDay(t, last));
    return {
      storeId: m.store_id, storeName: storeName(m.store_id), ym: m.ym, partial: !whole || m.ym >= thisMonth,
      sales: n(m.sales), netGroups: sum(rows.map((r) => r.netGroups)), netPeople: sum(rows.map((r) => r.netPeople)), cost: sum(rows.map((r) => r.cost)),
      reviewTotal: n(m.review_total), rating: n(m.review_rating), reviewInc: n(m.review_inc),
    };
  });
  const months: string[] = [];
  if (from) {
    for (let y = Number(from.slice(0, 4)), mo = Number(from.slice(5)); ; mo++) {
      if (mo > 12) { y++; mo = 1; }
      const ym = `${y}-${String(mo).padStart(2, "0")}`;
      if (ym > to) break;
      months.push(ym);
    }
  }
  const total = months.map((ym) => {
    const xs = byStore.filter((s) => s.ym === ym);
    const rt = sum(xs.map((s) => s.reviewTotal));
    const weighted = sum(xs.map((s) => s.reviewTotal === null || s.rating === null ? null : s.reviewTotal * s.rating));
    return {
      ym, partial: xs.some((s) => s.partial), sales: sum(xs.map((s) => s.sales)), netGroups: sum(xs.map((s) => s.netGroups)), netPeople: sum(xs.map((s) => s.netPeople)),
      cost: sum(xs.map((s) => s.cost)), reviewTotal: rt, reviewInc: sum(xs.map((s) => s.reviewInc)),
      rating: rt && weighted !== null ? Math.round(weighted / rt * 100) / 100 : null,
    };
  });
  // 最初の数字がある月より前は出さない
  const start = total.findIndex((m) => [m.sales, m.netGroups, m.cost, m.reviewTotal].some((v) => v !== null));
  return { months: start < 0 ? [] : total.slice(start), storeMonths: byStore };
}
