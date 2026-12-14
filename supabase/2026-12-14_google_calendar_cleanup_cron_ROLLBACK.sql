do $$ begin
  if exists (select 1 from cron.job where jobname = 'google-calendar-cleanup') then perform cron.unschedule('google-calendar-cleanup'); end if;
end $$;
drop function if exists public.google_calendar_cleanup_trigger();
