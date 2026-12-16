-- 精算書とPLの毎朝の検算（settle-pl-check）の定期実行（2026-12-16・担当C・社長OK）。毎朝7時（日本時間）= 22:00 UTC。
-- 異常があるときだけ #本部-経理監視 に件数を送る（月曜は「異常なし」1行）。止める: select cron.unschedule('settle-pl-check-daily');
begin;
create extension if not exists pg_cron;
create or replace function public.settle_pl_check_trigger()
returns void
language plpgsql
security definer
set search_path to 'public', 'net', 'extensions'
as $function$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/settle-pl-check';
  v_secret text; v_req bigint;
begin
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if v_secret is null or length(trim(v_secret)) = 0 then
    raise warning 'settle_pl_check_trigger: app_secrets.notify_slack_secret が未設定';
    return;
  end if;
  select net.http_post(
    url := c_fn,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', trim(v_secret)),
    body := jsonb_build_object('op', 'run', 'trigger', 'pg_cron'),
    timeout_milliseconds := 150000
  ) into v_req;
end $function$;
revoke all on function public.settle_pl_check_trigger() from public, anon, authenticated;
do $$ begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'settle-pl-check-daily';
exception when others then null;
end $$;
select cron.schedule('settle-pl-check-daily', '0 22 * * *', $$select public.settle_pl_check_trigger()$$);
commit;
