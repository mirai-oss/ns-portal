-- 移動前のSlack通知: 「相手が出社中のときだけ送る」の設定を追加（担当F・2026-12-14）
-- 出社中の判定は、スマレジの打刻（attendance_records: 出勤あり・退勤前、またはシフトの時間内）。既定は「出社中だけ」。
alter table public.google_calendar_travel_notify add column if not exists only_at_work boolean not null default true;
comment on column public.google_calendar_travel_notify.only_at_work is 'true: 通知の相手が出社中（今日の出勤打刻があり退勤前／またはシフト時間内）のときだけ送る';
