-- 集客のInstagram連携（つなぐ・投稿・予約・数字）（2026-12-24）
-- 2026-12-23b_shukyaku_brands_links.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24e_instagram_rollback.sql
-- 読み書きは Edge Function ig-api / ig-oauth-callback（service_role）だけ（RLS有効・ポリシーなし）。
-- 新しい表と関数を足すだけで、既存の表・関数は変えない。監査は既存の gbp_audit に action を ig_ で始めて入れる。
begin;

create table if not exists public.ig_accounts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null unique references public.shukyaku_brands(id) on delete cascade,  -- 看板1つにInstagram1つ
  ig_user_id text unique,               -- データ削除の依頼を受けたら空にする
  app_user_id text,                     -- アプリごとのID（Metaからの連携解除の通知が、こちらで来ても分かるように）
  username text,
  name text,
  token_cipher text,                    -- AES-256-GCM（鍵は GBP_TOKEN_KEY）
  key_version int not null default 1,
  scopes text not null default '',
  token_expires_at timestamptz,
  token_refreshed_at timestamptz,
  status text not null default 'active' check (status in ('active','invalid','disconnected')),
  followers_count int,
  media_count int,
  stats_at timestamptz,
  connected_by uuid references public.users(id),
  connected_at timestamptz not null default now(),
  last_error text
);

create table if not exists public.ig_oauth_states (
  state_hash text primary key,
  user_id uuid not null references public.users(id),
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  used_at timestamptz
);

create table if not exists public.ig_posts (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null,               -- 同じ内容を複数の看板に出したときのまとまり
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  body text not null default '',
  photo_url text not null,
  status text not null default 'draft' check (status in ('draft','scheduled','sending','published','failed')),
  scheduled_at timestamptz,
  published_at timestamptz,
  container_id text,                    -- Instagramの「公開前の入れ物」。あるうちは作り直さない
  publish_sent_at timestamptz,          -- 公開の命令を送った時刻。結果が分からないときに、自動で送り直さないための印
  media_id text,
  permalink text,
  error text,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'scheduled' or scheduled_at is not null)
);
create index if not exists ig_posts_brand_ix on public.ig_posts(brand_id, created_at desc);
create index if not exists ig_posts_sched_ix on public.ig_posts(scheduled_at) where status = 'scheduled';

do $$
declare t text;
begin
  foreach t in array array['ig_accounts','ig_oauth_states','ig_posts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', 'none', 'excluded', '集客。service_role だけが読み書き。見える法人・店の判定は Edge Function ig-api'
  from (values ('ig_accounts'), ('ig_oauth_states'), ('ig_posts')) v(t)
on conflict (table_name) do nothing;

-- 10分ごと: 予約投稿・途中で止まった投稿の続き・トークンの更新・フォロワー数の取得。やることが無ければ呼ばない
create or replace function public.ig_tick_trigger() returns void
language plpgsql security definer set search_path to 'public', 'net', 'extensions'
as $$
declare
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text;
begin
  if not exists (select 1 from ig_posts where status = 'scheduled' and scheduled_at <= now())
     and not exists (select 1 from ig_posts where status = 'sending' and updated_at < now() - interval '10 minutes')
     and not exists (select 1 from ig_accounts where status = 'active' and token_expires_at < now() + interval '10 days'
                     and coalesce(token_refreshed_at, connected_at) < now() - interval '24 hours')
     and not exists (select 1 from ig_accounts where status = 'active' and (stats_at is null or stats_at < now() - interval '20 hours'))
  then return; end if;
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if coalesce(trim(v_secret), '') = '' then raise warning 'ig_tick_trigger: 合言葉が未設定'; return; end if;
  perform net.http_post(
    url := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/ig-api',
    headers := jsonb_build_object('Content-Type','application/json','apikey',c_anon,
      'Authorization','Bearer ' || c_anon,'x-notify-secret',trim(v_secret)),
    body := jsonb_build_object('action','tick'),
    timeout_milliseconds := 120000);
end $$;
revoke all on function public.ig_tick_trigger() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'ig-tick') then perform cron.unschedule('ig-tick'); end if;
  perform cron.schedule('ig-tick', '*/10 * * * *', $cmd$select public.ig_tick_trigger()$cmd$);
end $$;

commit;
