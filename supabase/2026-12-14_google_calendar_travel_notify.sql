-- Googleカレンダー連携: 「移動の30分前に、次の移動先をSlackで知らせる」相手の設定（担当F・2026-12-14）
-- 社長（予定の持ち主）が、共有した相手ごとに「知らせる」を選ぶ。表は service_role（Edge Function）だけが読み書きする。
create table if not exists public.google_calendar_travel_notify (
  owner_user_id  uuid not null references public.users(id) on delete cascade,
  target_user_id uuid not null references public.users(id) on delete cascade,
  created_at     timestamptz not null default now(),
  primary key (owner_user_id, target_user_id),
  check (owner_user_id <> target_user_id)
);
comment on table public.google_calendar_travel_notify is '移動前のSlack通知の相手（持ち主→相手）。共有していて、Slack紐付け済みの人だけ。通知の送信は google-calendar-api の travel_notify_tick（5分ごと）';
alter table public.google_calendar_travel_notify enable row level security;
revoke all on public.google_calendar_travel_notify from anon, authenticated, public;
grant select, insert, update, delete on public.google_calendar_travel_notify to service_role;

-- 5分ごとの実行（既存の毎時の片付けと同じ方式: x-notify-secret で google-calendar-api を呼ぶ）
create or replace function public.google_calendar_travel_notify_trigger()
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
    raise warning 'google_calendar_travel_notify_trigger: app_secrets.notify_slack_secret が未設定';
    return;
  end if;
  select net.http_post(
    url := c_fn,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', c_anon,
      'Authorization', 'Bearer ' || c_anon,
      'x-notify-secret', trim(v_secret)),
    body := jsonb_build_object('action', 'travel_notify_tick'),
    timeout_milliseconds := 50000
  ) into v_req;
end $$;
revoke all on function public.google_calendar_travel_notify_trigger() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'google-calendar-travel-notify') then
    perform cron.unschedule('google-calendar-travel-notify');
  end if;
  perform cron.schedule('google-calendar-travel-notify', '*/5 * * * *', $cmd$select public.google_calendar_travel_notify_trigger()$cmd$);
end $$;
