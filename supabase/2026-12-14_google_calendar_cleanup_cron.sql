-- Googleカレンダー連携: 無効化・退職・対象ロールから外れた人の接続を、Google側で失効→削除する定期ジョブ（毎時5分）
-- 呼び先: Edge Function google-calendar-api (action=cleanup)。認証は pending-reminders と同じ x-notify-secret。
-- 戻し: 2026-12-14_google_calendar_cleanup_cron_ROLLBACK.sql
create or replace function public.google_calendar_cleanup_trigger()
returns void
language plpgsql
security definer
set search_path to 'public', 'net', 'extensions'
as $$
declare
  c_fn   constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/google-calendar-api';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; v_req bigint;
begin
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if v_secret is null or length(trim(v_secret)) = 0 then
    raise warning 'google_calendar_cleanup_trigger: app_secrets.notify_slack_secret が未設定';
    return;
  end if;
  select net.http_post(
    url := c_fn,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', c_anon,
      'Authorization', 'Bearer ' || c_anon,
      'x-notify-secret', trim(v_secret)),
    body := jsonb_build_object('action', 'cleanup'),
    timeout_milliseconds := 30000
  ) into v_req;
end $$;
revoke all on function public.google_calendar_cleanup_trigger() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'google-calendar-cleanup') then
    perform cron.unschedule('google-calendar-cleanup');
  end if;
  perform cron.schedule('google-calendar-cleanup', '5 * * * *', $cmd$select public.google_calendar_cleanup_trigger()$cmd$);
end $$;
