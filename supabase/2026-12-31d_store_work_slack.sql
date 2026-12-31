-- 店の iPad の仕事と Slack（2026-12-31 社長）。31c の後に流す。何度流しても同じ結果。戻し: 2026-12-31d_store_work_slack_rollback.sql
-- スイッチは app_settings.store_work_slack: requests = Slack からのお願いと返事の知らせ／notices = 清掃・遅れ・温度・故障・翌朝のまとめ。どちらも最初は OFF
begin;
create table if not exists public.stw_slack (             -- 出した通知。後で同じ行を書き換えるため
  key text primary key check (char_length(key) <= 120),
  notification_id uuid not null, created_at timestamptz not null default now()
);
create table if not exists public.stw_off (               -- お店のお休みの日（遅れの知らせを出さない）
  store_id uuid not null references public.stores(id), off_on date not null,
  by_user uuid references public.users(id), created_at timestamptz not null default now(), primary key (store_id, off_on)
);
alter table public.stw_stores add column if not exists slack_key text; -- slack_channels.channel_key
update public.stw_stores set slack_key = 'store.honten' where store_id = 'bee9f74a-2079-4cf1-87d6-eb758e193d33' and slack_key is null;
do $$ declare t text; begin
  foreach t in array array['stw_slack','stw_off'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
    insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
    values (t, 'corp', 'none', 'excluded', '店の iPad の仕事。service_role だけが読み書き。見える店の判定は Edge Function store-work') on conflict (table_name) do nothing;
  end loop; end $$;
insert into public.slack_channels (channel_key, slack_channel_id, display_name, purpose, is_active)
values ('store.fault', 'C0D18F3CTHQ', '故障報告', '店の iPad からの故障の報告（本部・店長以上）。1件1行で、状態が変わると同じ行を書き換える', true) on conflict (channel_key) do nothing;
insert into public.app_settings (key, value) values ('store_work_slack', '{"requests":false,"notices":false,"fault_key":"store.fault","hq_key":"hq.chat"}'::jsonb) on conflict (key) do nothing;

create or replace function public.stw_tick_trigger() returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare v_secret text; begin
  if not coalesce((select (value->>'notices')::boolean from app_settings where key = 'store_work_slack'), false) then return; end if;
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if coalesce(trim(v_secret), '') = '' then raise warning 'stw_tick_trigger: 合言葉が未設定'; return; end if;
  perform net.http_post(url := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/store-work',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', trim(v_secret)),
    body := '{"action":"tick"}'::jsonb, timeout_milliseconds := 60000);
end $$;
revoke all on function public.stw_tick_trigger() from public, anon, authenticated;
select cron.schedule('stw-tick', '3-59/10 * * * *', 'select public.stw_tick_trigger()');
commit;
