-- 戻し: 定期実行を解除し、関数・表を消す（deposit_check_log は残す）。
begin;
select cron.unschedule('deposit-check-evening');
drop function if exists public.deposit_check_trigger();
drop function if exists public.deposit_check_readiness(date);
drop table if exists public.deposit_check_feed_jobs;
drop table if exists public.deposit_check_runs;
commit;
