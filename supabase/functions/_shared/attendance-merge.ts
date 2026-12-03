// スマレジの勤務実績を「漏れなく・おかしなものは取り込まずに知らせる」ための部品（担当D・2026-12-03・社長承認）
//
// 背景（実例で確認済み）:
//  ①日別の取得口（/shifts/staffs/{id}/daily?division=result）は、同じ店・同じ日の2件目以降（番号 "1","2"…）を
//    これまで読んでいなかった。
//  ②日別の取得口は、一部の日をそもそも返さないことがある。打刻を1件ずつ返す取得口（/shifts/results）には全件ある。
//    ※この取得口には shiftResultId が無く、時刻は「日本時間の値に末尾 Z が付いた形」で返る（2026-12-03 実際の返事で確認）。
//
// 社長の決定（2026-12-03）: 「同じ日で同じような時間や、翌日16時までなど明らかにおかしいものは取り込まないで、アラートを出す」
//   → 取り込まない条件は judge() の2つ。すでに取り込み済みの行（known）は、いじらない（消さない・書き換えない）。

export type Rec = {
  date: string;                    // 勤務日 YYYY-MM-DD
  storeIdSmaregi: string;
  shiftResultId: string;           // 日別の取得口の本物のID、または補った行の合成ID（R<スタッフID>_<出勤の日時の数字14桁>）
  attendance: string | null;       // ISO（+09:00 付き）
  leaving: string | null;
  tardy: boolean;
  earlyLeaving: boolean;
  dutyMinute: number | null;
  personnelExpenses: number | null;
  breakStart1: string | null; breakEnd1: string | null; breakStart2: string | null; breakEnd2: string | null;
  origin: "daily" | "results";
};

/** 取り込まない上限: 1回の勤務がこれを超えたら「明らかにおかしい」（分） */
export const MAX_SHIFT_MINUTES = 16 * 60;
/** 同じ人の同じ日の別の勤務と、これ以上重なったら「同じような時間」（分） */
export const OVERLAP_MINUTES = 10;

const ms = (s: string | null | undefined): number | null => {
  if (!s) return null;
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? t : null;
};

/** 打刻を1件ずつ返す取得口の時刻（日本時間の値に末尾 Z）→ +09:00 付きの ISO。空なら null */
export function wallToIso(s: unknown): string | null {
  if (typeof s !== "string" || !s) return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z)?$/);
  return m ? `${m[1]}+09:00` : (/[+-]\d{2}:\d{2}$/.test(s) ? s : null);
}

/** 日別の取得口の返事（shiftDaily）を、番号 "0","1",… のぶんまで全部ひらく。見積もり人件費は日×店の合計なので、先頭の1件にだけ付ける */
export function flattenDaily(daily: Record<string, any>): Rec[] {
  const out: Rec[] = [];
  for (const [dateStr, byStore] of Object.entries<any>(daily ?? {})) {
    for (const [storeId, entry] of Object.entries<any>(byStore ?? {})) {
      const idxs = Object.keys(entry ?? {}).filter((k) => /^\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
      idxs.forEach((k, i) => {
        const rec = entry[k];
        if (!rec) return;
        out.push({
          date: dateStr, storeIdSmaregi: storeId,
          shiftResultId: String(rec.shiftResultId ?? ""),
          attendance: rec.attendance || null, leaving: rec.leaving || null,
          tardy: rec.tardyFlag === "1", earlyLeaving: rec.earlyLeavingFlag === "1",
          dutyMinute: rec.dutyMinute ?? null,
          personnelExpenses: i === 0 && entry?.personnelExpenses ? Number(entry.personnelExpenses) : null,
          breakStart1: rec.breakStartTime1 || null, breakEnd1: rec.breakEndTime1 || null,
          breakStart2: rec.breakStartTime2 || null, breakEnd2: rec.breakEndTime2 || null,
          origin: "daily",
        });
      });
    }
  }
  return out;
}

/** 打刻を1件ずつ返す取得口の返事 → Rec。合成IDは R<スタッフID>_<出勤の日時の数字14桁> */
export function resultsToRecs(list: any[]): Rec[] {
  const out: Rec[] = [];
  for (const x of list ?? []) {
    const att = wallToIso(x?.attendanceAt);
    if (!att || !x?.shiftDate || !x?.storeId) continue;
    const digits = String(att).slice(0, 19).replace(/[-:T]/g, "");
    out.push({
      date: String(x.shiftDate), storeIdSmaregi: String(x.storeId),
      shiftResultId: `R${x.staffId}_${digits}`,
      attendance: att, leaving: wallToIso(x?.leavingAt),
      tardy: Number(x?.tardyMinutes ?? 0) > 0, earlyLeaving: Number(x?.earlyLeavingMinutes ?? 0) > 0,
      dutyMinute: x?.workingMinutes != null ? Number(x.workingMinutes) : null,
      personnelExpenses: null,
      breakStart1: wallToIso(x?.break1StartAt), breakEnd1: wallToIso(x?.break1EndAt),
      breakStart2: wallToIso(x?.break2StartAt), breakEnd2: wallToIso(x?.break2EndAt),
      origin: "results",
    });
  }
  return out;
}

/** 日別の取得口に無い打刻（同じ店・同じ出勤の時刻が無いもの）だけを足す */
export function mergeResults(daily: Rec[], results: Rec[]): Rec[] {
  const seen = new Set(daily.map((r) => `${r.storeIdSmaregi}|${ms(r.attendance)}`));
  const extra = results.filter((r) => !seen.has(`${r.storeIdSmaregi}|${ms(r.attendance)}`));
  return [...daily, ...extra];
}

export type Rejected = { rec: Rec; reason: string };

/**
 * 取り込む／取り込まないを決める。
 *  ・退勤が出勤より前 → 取り込まない
 *  ・1回の勤務が MAX_SHIFT_MINUTES（16時間）を超える → 取り込まない
 *  ・同じ人の同じ勤務日の別の勤務と、OVERLAP_MINUTES 以上重なる → 後から始まったほうを取り込まない
 *  ・known（すでに取り込み済み）は、いじらない: 取り込まない側にはしない（重なりの判定では先に残す）
 * 退勤がまだ無い（勤務中）の記録は、長さ・重なりの判定の対象外（取り込む）。
 */
export function judge(recs: Rec[], isKnown: (r: Rec) => boolean): { accepted: Rec[]; rejected: Rejected[] } {
  const rejected: Rejected[] = [];
  const pass: Rec[] = [];
  for (const r of recs) {
    if (isKnown(r)) { pass.push(r); continue; }
    const a = ms(r.attendance), l = ms(r.leaving);
    if (a != null && l != null) {
      if (l < a) { rejected.push({ rec: r, reason: "退勤が出勤より前になっています" }); continue; }
      if ((l - a) / 60000 > MAX_SHIFT_MINUTES) { rejected.push({ rec: r, reason: `1回の勤務が${MAX_SHIFT_MINUTES / 60}時間を超えています` }); continue; }
    }
    pass.push(r);
  }
  // 重なり: 勤務日ごとに、出勤の早い順（取り込み済み・日別の取得口を優先）に残していく
  const byDate = new Map<string, Rec[]>();
  for (const r of pass) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);
  const accepted: Rec[] = [];
  for (const list of byDate.values()) {
    list.sort((x, y) => (Number(isKnown(y)) - Number(isKnown(x))) || ((ms(x.attendance) ?? 0) - (ms(y.attendance) ?? 0)) || (Number(y.origin === "daily") - Number(x.origin === "daily")));
    const kept: Rec[] = [];
    for (const r of list) {
      const a = ms(r.attendance), l = ms(r.leaving);
      let clash = false;
      if (!isKnown(r) && a != null && l != null) {
        for (const k of kept) {
          const ka = ms(k.attendance), kl = ms(k.leaving);
          if (ka == null || kl == null) continue;
          const overlap = (Math.min(l, kl) - Math.max(a, ka)) / 60000;
          if (overlap >= OVERLAP_MINUTES) { clash = true; break; }
        }
      }
      if (clash) rejected.push({ rec: r, reason: "同じ日の別の勤務と時間が重なっています" });
      else kept.push(r);
    }
    accepted.push(...kept);
  }
  return { accepted, rejected };
}
