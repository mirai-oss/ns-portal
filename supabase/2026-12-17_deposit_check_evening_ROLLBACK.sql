-- 戻し: 定期実行を解除し、関数・表を消す（deposit_check_log は残す）。
-- このあと必ず: tori-dashboard の .github/workflows/deposit-check.yml の cron 行（- cron: '0 7 * * *'）を元に戻す（外していた場合）。戻さないと入金チェックが動かなくなる。
begin;
select cron.unschedule('deposit-check-evening');
drop function if exists public.deposit_check_trigger();
drop function if exists public.deposit_check_readiness(date);
drop table if exists public.deposit_check_cash_jobs;
drop table if exists public.deposit_check_feed_jobs;
drop table if exists public.deposit_check_runs;
commit;
