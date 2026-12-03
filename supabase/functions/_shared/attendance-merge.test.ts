import { assertEquals } from "jsr:@std/assert@1";
import { flattenDaily, judge, mergeResults, resultsToRecs, wallToIso, type Rec } from "./attendance-merge.ts";

const mk = (date: string, store: string, att: string, lv: string | null, id: string, origin: "daily" | "results" = "daily"): Rec => ({
  date, storeIdSmaregi: store, shiftResultId: id, attendance: `${date}T${att}+09:00`, leaving: lv ? (lv.includes("T") ? lv : `${date}T${lv}+09:00`) : null,
  tardy: false, earlyLeaving: false, dutyMinute: null, personnelExpenses: null, breakStart1: null, breakEnd1: null, breakStart2: null, breakEnd2: null, origin,
});

Deno.test("wallToIso: 日本時間の値に付いた末尾Zを+09:00に直す", () => {
  assertEquals(wallToIso("2026-11-04T17:51:51Z"), "2026-11-04T17:51:51+09:00");
  assertEquals(wallToIso("2026-11-05T10:04:37+09:00"), "2026-11-05T10:04:37+09:00");
  assertEquals(wallToIso(null), null);
  assertEquals(wallToIso(""), null);
});

Deno.test("flattenDaily: 同じ店・同じ日の2件目も読む。見積もり人件費は先頭の1件だけ", () => {
  const daily = { "2026-11-24": { "3": { "0": { shiftResultId: "1", attendance: "2026-11-24T10:58:00+09:00", leaving: "2026-11-24T15:31:00+09:00", dutyMinute: 273 },
    "1": { shiftResultId: "2", attendance: "2026-11-24T16:10:42+09:00", leaving: "2026-11-25T16:10:00+09:00", dutyMinute: 1439 }, personnelExpenses: "36373" } } };
  const r = flattenDaily(daily);
  assertEquals(r.map((x) => x.shiftResultId), ["1", "2"]);
  assertEquals(r.map((x) => x.personnelExpenses), [36373, null]);
});

Deno.test("flattenDaily: 数字でないキー(personnelExpenses)は勤務として読まない・空の返事", () => {
  assertEquals(flattenDaily({ "2026-11-01": { "3": { personnelExpenses: "100" } } }), []);
  assertEquals(flattenDaily({}), []);
});

Deno.test("resultsToRecs: 時刻の変換・合成ID・出勤が無いものは捨てる", () => {
  const r = resultsToRecs([
    { shiftDate: "2026-11-04", staffId: "264", storeId: "6", attendanceAt: "2026-11-04T17:51:51Z", leavingAt: "2026-11-04T21:55:59Z", workingMinutes: 240, tardyMinutes: 0, earlyLeavingMinutes: 65, break1StartAt: null },
    { shiftDate: "2026-11-05", staffId: "264", storeId: "6", attendanceAt: null },
  ]);
  assertEquals(r.length, 1);
  assertEquals(r[0].shiftResultId, "R264_20261104175151");
  assertEquals(r[0].attendance, "2026-11-04T17:51:51+09:00");
  assertEquals(r[0].earlyLeaving, true);
  assertEquals(r[0].tardy, false);
  assertEquals(r[0].dutyMinute, 240);
  assertEquals(r[0].origin, "results");
});

Deno.test("mergeResults: 日別に無い打刻だけ足す（同じ店・同じ出勤時刻は足さない）", () => {
  const d = [mk("2026-11-05", "3", "10:04:37", "16:00:36", "21667")];
  const rs = [mk("2026-11-05", "3", "10:04:37", "16:00:36", "R1_x", "results"), mk("2026-11-04", "6", "17:51:51", "21:55:59", "R1_y", "results")];
  const m = mergeResults(d, rs);
  assertEquals(m.map((x) => x.shiftResultId), ["21667", "R1_y"]);
});

Deno.test("judge: 16時間超（翌日16時まで）は取り込まない", () => {
  const ok = mk("2026-11-24", "3", "10:58:00", "15:31:00", "1");
  const bad = mk("2026-11-24", "3", "16:10:42", "2026-11-25T16:10:00+09:00", "2");
  const { accepted, rejected } = judge([ok, bad], () => false);
  assertEquals(accepted.map((x) => x.shiftResultId), ["1"]);
  assertEquals(rejected.map((x) => x.rec.shiftResultId), ["2"]);
  assertEquals(rejected[0].reason.includes("16時間"), true);
});

Deno.test("judge: 夜勤（18時〜翌5時）は取り込む", () => {
  const night = mk("2026-11-10", "6", "18:00:00", "2026-11-11T05:00:00+09:00", "9");
  assertEquals(judge([night], () => false).accepted.length, 1);
});

Deno.test("judge: 退勤が出勤より前は取り込まない", () => {
  const bad = mk("2026-11-10", "6", "18:00:00", "17:00:00", "9");
  assertEquals(judge([bad], () => false).rejected.length, 1);
});

Deno.test("judge: 同じ日で時間が重なるものは、後から始まる側を取り込まない（日別の取得口を優先）", () => {
  const a = mk("2026-11-10", "3", "10:00:00", "16:00:00", "1");
  const dup = mk("2026-11-10", "6", "10:02:00", "16:01:00", "R1_z", "results");
  const { accepted, rejected } = judge([dup, a], () => false);
  assertEquals(accepted.map((x) => x.shiftResultId), ["1"]);
  assertEquals(rejected.map((x) => x.rec.shiftResultId), ["R1_z"]);
});

Deno.test("judge: 移動の数分の重なり(10分未満)は取り込む・昼夜の連続は取り込む", () => {
  const a = mk("2026-11-10", "3", "10:00:00", "16:05:00", "1");
  const b = mk("2026-11-10", "6", "16:00:00", "22:00:00", "2");
  assertEquals(judge([a, b], () => false).accepted.length, 2);
});

Deno.test("judge: 取り込み済み(known)は取り込まない側にしない・いじらない", () => {
  const known = mk("2026-11-24", "3", "16:10:42", "2026-11-25T16:10:00+09:00", "2");
  const { accepted, rejected } = judge([known], (r) => r.shiftResultId === "2");
  assertEquals(accepted.length, 1);
  assertEquals(rejected.length, 0);
});

Deno.test("judge: 取り込み済みと重なる新しい記録は取り込まない", () => {
  const known = mk("2026-11-10", "3", "10:00:00", "16:00:00", "1");
  const fresh = mk("2026-11-10", "6", "10:00:00", "16:00:00", "R1_q", "results");
  const { accepted, rejected } = judge([fresh, known], (r) => r.shiftResultId === "1");
  assertEquals(accepted.map((x) => x.shiftResultId), ["1"]);
  assertEquals(rejected.length, 1);
});

Deno.test("judge: 勤務中（退勤なし）は長さ・重なりの判定の対象外", () => {
  const open = mk("2026-11-10", "3", "10:00:00", null, "1");
  const other = mk("2026-11-10", "6", "11:00:00", "15:00:00", "2");
  assertEquals(judge([open, other], () => false).accepted.length, 2);
});

Deno.test("judge: おかしい記録のせいで、正しい記録が巻き込まれて落ちない", () => {
  const bad = mk("2026-11-24", "3", "09:00:00", "2026-11-25T16:00:00+09:00", "1");   // 31時間
  const good = mk("2026-11-24", "6", "17:00:00", "22:00:00", "2");                    // bad と重なるが bad は先に除かれる
  const { accepted, rejected } = judge([bad, good], () => false);
  assertEquals(accepted.map((x) => x.shiftResultId), ["2"]);
  assertEquals(rejected.map((x) => x.rec.shiftResultId), ["1"]);
});
