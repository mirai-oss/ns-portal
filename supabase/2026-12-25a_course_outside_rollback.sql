-- 2026-12-25a_course_outside.sql の戻し（先に Edge Function course-api を前の版に戻す）
begin;
select cron.unschedule('crs-daily-read') where exists (select 1 from cron.job where jobname = 'crs-daily-read');
drop function if exists public.crs_daily_read();
alter table public.crs_media_accounts drop column if exists hidden_nos;
commit;
