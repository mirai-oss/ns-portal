begin;
drop function if exists public.attendance_daily_watch(boolean, boolean, date);
drop function if exists public.attendance_watch_reconcile();
drop table if exists public.sf_attendance_watch_sent;
commit;
