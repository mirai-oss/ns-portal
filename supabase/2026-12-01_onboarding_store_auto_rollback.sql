-- 2026-12-01_onboarding_store_auto.sql の戻し
begin;
select cron.alter_job(job_id := jobid, command := 'select public.onboarding_open_missing(); select public.onboarding_failed_task_sync();')
  from cron.job where jobname = 'onboarding-open-missing';
drop function if exists public.onboarding_store_sync_auto();
commit;
