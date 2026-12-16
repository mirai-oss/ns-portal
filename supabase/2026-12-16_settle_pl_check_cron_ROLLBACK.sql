do $$ begin perform cron.unschedule(jobid) from cron.job where jobname = 'settle-pl-check-daily'; exception when others then null; end $$;
drop function if exists public.settle_pl_check_trigger();
