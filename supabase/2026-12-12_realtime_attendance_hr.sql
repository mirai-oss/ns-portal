-- 画面のリアルタイム更新（管理ボード19番・順番4・担当D）: 勤怠・人事変更の申請に「中身のない合図」を付ける。
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み（ns_rt_attach・受信ポリシー）。
-- 付けるもの（文単位・合図に氏名/金額/ID は載らない・失敗しても元の保存は止まらない）:
--   sf_attendance_requests        勤怠の追加・修正・取消の申請（kintai.html の「最近の申請」「承認画面」）
--   sf_attendance_request_events  申請への質問・回答・履歴（kintai.html の「確認の質問が届いています」）
--   hr_change_forms               人事変更の申請（hr-change-form.html の一覧・承認待ち件数）
-- 話題は ns:approvals。hr_change_requests など担当F が付け済みのテーブルには触れない。
select public.ns_rt_attach('public.sf_attendance_requests', 'ns:approvals');
select public.ns_rt_attach('public.sf_attendance_request_events', 'ns:approvals');
select public.ns_rt_attach('public.hr_change_forms', 'ns:approvals');
