-- 画面と shop-api を前の版に戻してから流す（列 pr_title・pr_body は、書いた文が消えるので残す）
select cron.unschedule('shp-scheduled-run');
drop function if exists public.shp_scheduled_run();
drop table if exists public.shp_scheduled;
