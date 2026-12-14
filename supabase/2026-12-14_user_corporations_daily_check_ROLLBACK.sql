-- 戻し: 毎朝の差分チェックを止めて、関数とログ表を消す（user_corporations 本体は残る）。
begin;
select cron.unschedule('user-corporations-check') where exists (select 1 from cron.job where jobname = 'user-corporations-check');
drop function if exists public.user_corporations_check(boolean);
drop table if exists public.user_corporations_check_log;
commit;
