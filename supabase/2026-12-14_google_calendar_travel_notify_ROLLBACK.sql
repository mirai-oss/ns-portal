-- 戻し: 通知の定期ジョブ・関数・設定表を外す（Edge Function側は前の版を再デプロイ）
do $$ begin
  if exists (select 1 from cron.job where jobname = 'google-calendar-travel-notify') then perform cron.unschedule('google-calendar-travel-notify'); end if;
end $$;
drop function if exists public.google_calendar_travel_notify_trigger();
drop table if exists public.google_calendar_travel_notify;
