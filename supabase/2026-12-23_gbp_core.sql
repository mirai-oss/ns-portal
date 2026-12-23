-- 集客（Googleビジネスプロフィール連携）の土台（2026-12-23・社長依頼）
-- 設計: 複数のGoogleアカウントをつなげる（法人を分けても、その法人のアカウントを足すだけ）／お店ごとに「つなぐ・つながない」を選ぶ
-- 読み書きは Edge Function gbp-api（service_role）だけ。画面からの直接アクセスは不可（RLS有効・ポリシーなし）。
-- Googleから取った口コミの保存は30日以内（Googleの規約）。定期取得のたびに fetched_at を更新し、30日取り直せなかった行は消す。
-- 新しい表と関数を足すだけで、既存の表・関数は変えない。戻し: 2026-12-23_gbp_core_rollback.sql
begin;

create table if not exists public.gbp_connections (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'google' check (provider in ('google','instagram')),
  account_email text not null,
  account_sub text not null,
  corporation_id uuid references public.corporations(id),
  token_cipher text,
  key_version int not null default 1,
  scopes text not null default '',
  status text not null default 'active' check (status in ('active','invalid','disconnected')),
  connected_by uuid references public.users(id),
  connected_at timestamptz not null default now(),
  last_used_at timestamptz,
  last_error text,
  unique (provider, account_sub)
);

create table if not exists public.gbp_oauth_states (
  state_hash text primary key,
  user_id uuid not null references public.users(id),
  code_verifier text not null,
  corporation_id uuid references public.corporations(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  used_at timestamptz
);

create table if not exists public.gbp_locations (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references public.gbp_connections(id) on delete cascade,
  account_name text not null,          -- accounts/123
  location_name text not null,         -- locations/456
  title text not null default '',
  address text not null default '',
  place_id text,
  maps_uri text,
  review_uri text,
  can_food_menu boolean not null default false,
  can_post boolean not null default true,
  store_id uuid references public.stores(id),
  enabled boolean not null default false,   -- つなぐ／つながない（最初は必ず「つながない」）
  reply_note text not null default '',      -- 返信の下書きに使うお店の決まりごと（署名・避ける言い方など）
  reviews_synced_at timestamptz,
  reviews_full_at timestamptz,         -- 全件を取り直した日時（1日1回。消えた口コミの片付けと30日保存の更新）
  rating numeric(3,2),
  review_total int,
  seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (connection_id, location_name),
  check (not enabled or store_id is not null)
);
-- 同じお店を2つのアカウントから同時につながない（返信・投稿の二重送信を防ぐ）
create unique index if not exists gbp_locations_enabled_uq on public.gbp_locations(location_name) where enabled;
create index if not exists gbp_locations_store_ix on public.gbp_locations(store_id);

create table if not exists public.gbp_reviews (
  id uuid primary key default gen_random_uuid(),
  location_id uuid not null references public.gbp_locations(id) on delete cascade,
  review_name text not null unique,
  reviewer_name text not null default '',
  star int not null check (star between 1 and 5),
  comment text not null default '',
  reviewed_at timestamptz not null,
  updated_at timestamptz,
  reply_comment text,
  reply_at timestamptz,
  no_reply_needed boolean not null default false,
  draft_reply text,
  draft_reply_ja text,        -- 外国語で返すときの、確認用の日本語訳
  comment_ja text,            -- 口コミの日本語訳
  draft_caution text,         -- 人がよく読んでから返すべき理由（食中毒・けが・返金など）
  draft_source text check (draft_source in ('ai','template','manual')),
  draft_at timestamptz,
  ai_used boolean not null default false,   -- 送った返信がAIの下書きを元にしたか
  fetched_at timestamptz not null default now()
);
create index if not exists gbp_reviews_loc_ix on public.gbp_reviews(location_id, reviewed_at desc);
create index if not exists gbp_reviews_todo_ix on public.gbp_reviews(location_id) where reply_comment is null and not no_reply_needed;

create table if not exists public.gbp_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  body text not null,
  created_by uuid references public.users(id),
  updated_at timestamptz not null default now()
);

create table if not exists public.gbp_posts (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null,       -- 同じ内容を複数のお店に出したときのまとまり
  location_id uuid not null references public.gbp_locations(id) on delete cascade,
  topic text not null default 'STANDARD' check (topic in ('STANDARD','EVENT','OFFER')),
  body text not null default '',
  title text not null default '',
  start_date date, end_date date,
  cta_type text, cta_url text,
  photo_url text,
  status text not null default 'draft' check (status in ('draft','scheduled','sending','published','failed')),
  scheduled_at timestamptz,
  published_at timestamptz,
  google_name text,
  error text,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'scheduled' or scheduled_at is not null)
);
create index if not exists gbp_posts_loc_ix on public.gbp_posts(location_id, created_at desc);
create index if not exists gbp_posts_sched_ix on public.gbp_posts(scheduled_at) where status = 'scheduled';

create table if not exists public.gbp_audit (
  id bigint generated always as identity primary key,
  user_id uuid,
  location_id uuid,
  action text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['gbp_connections','gbp_oauth_states','gbp_locations','gbp_reviews','gbp_templates','gbp_posts','gbp_audit'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- 投稿・写真の置き場（Googleが取りに来るため公開。名前は推測できない乱数にし、アップロードはEFだけ）
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gbp-media', 'gbp-media', true, 5242880, array['image/jpeg','image/png'])
on conflict (id) do nothing;

-- 10分ごと: 口コミの取得（1時間に1回）・返信の下書き・予約投稿。つないだアカウントが無い間は何もしない
create or replace function public.gbp_tick_trigger() returns void
language plpgsql security definer set search_path to 'public', 'net', 'extensions'
as $$
declare
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text;
begin
  if not exists (select 1 from gbp_connections c join gbp_locations l on l.connection_id = c.id
                 where c.status = 'active' and l.enabled) then return; end if;
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if coalesce(trim(v_secret), '') = '' then raise warning 'gbp_tick_trigger: 合言葉が未設定'; return; end if;
  perform net.http_post(
    url := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/gbp-api',
    headers := jsonb_build_object('Content-Type','application/json','apikey',c_anon,
      'Authorization','Bearer ' || c_anon,'x-notify-secret',trim(v_secret)),
    body := jsonb_build_object('action','tick'),
    timeout_milliseconds := 120000);
end $$;
revoke all on function public.gbp_tick_trigger() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'gbp-tick') then perform cron.unschedule('gbp-tick'); end if;
  perform cron.schedule('gbp-tick', '*/10 * * * *', $cmd$select public.gbp_tick_trigger()$cmd$);
end $$;

commit;
