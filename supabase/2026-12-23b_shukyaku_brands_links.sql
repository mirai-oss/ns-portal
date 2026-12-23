-- 集客 第2段（2026-12-23）: 看板（1店舗の下の屋号）・スタッフ別の口コミURL・法人ごとの絞り込み
-- 2026-12-23_gbp_core.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-23b_shukyaku_brands_links_rollback.sql
-- 読み書きは Edge Function gbp-api / review-go（service_role）だけ（RLS有効・ポリシーなし）。
begin;

create table if not exists public.shukyaku_brands (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id),
  name text not null,
  ad_brand_name text not null default '',   -- ad_costs.brand_name と同じ値。空=店の主看板
  listing_id uuid references public.google_place_listings(id) on delete set null,
  place_id text,
  sort_order int not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, name)
);

-- 初期データ: 口コミの掲載（google_place_listings）から作る。作り済みの掲載は飛ばす
insert into public.shukyaku_brands (store_id, name, ad_brand_name, listing_id, place_id, sort_order)
select l.store_id,
       coalesce(nullif(trim(l.display_name), ''), l.listing_name),
       case when l.listing_name in ('匠味 川崎', '匠味 新横浜', 'うお蔵 新横浜') then l.listing_name
            when l.listing_name = 'カラオケ 彩-irodori 新横浜アリーナ通り店' then '彩 新横浜'
            else '' end,
       l.id, l.place_id,
       case when l.is_primary then 0 else greatest(l.sort_order, 1) end
  from public.google_place_listings l
 where not exists (select 1 from public.shukyaku_brands b where b.listing_id = l.id)
on conflict (store_id, name) do nothing;

alter table public.gbp_locations add column if not exists brand_id uuid references public.shukyaku_brands(id) on delete set null;
alter table public.gbp_templates add column if not exists corporation_id uuid references public.corporations(id);

create table if not exists public.review_links (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Za-z0-9]{10}$'),
  brand_id uuid not null references public.shukyaku_brands(id),
  user_id uuid references public.users(id),
  label text not null default '',           -- 「レジ前」など、人でないURL用
  is_active boolean not null default true,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  check (user_id is not null or label <> '')
);
create unique index if not exists review_links_brand_user_uq on public.review_links(brand_id, user_id) where user_id is not null;

create table if not exists public.review_link_clicks (
  id bigint generated always as identity primary key,
  link_id uuid not null references public.review_links(id) on delete cascade,
  clicked_at timestamptz not null default now(),
  visitor_hash text,                        -- 二度押しの判定用（30日で消す）。IPや端末の情報そのものは保存しない
  counted boolean not null default true,
  used_review_key text
);
create index if not exists review_link_clicks_link_ix on public.review_link_clicks(link_id, clicked_at);
create index if not exists review_link_clicks_hash_ix on public.review_link_clicks(clicked_at) where visitor_hash is not null;

-- 口コミ本文・投稿者名・星は入れない（Googleの内容は30日しか持てないため）
create table if not exists public.review_credits (
  review_key text primary key,              -- sha256(review_name)
  brand_id uuid not null references public.shukyaku_brands(id),
  link_id uuid references public.review_links(id) on delete set null,
  status text not null check (status in ('estimated','unknown')),
  reason text,
  reviewed_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists review_credits_brand_ix on public.review_credits(brand_id, reviewed_at);

do $$
declare t text;
begin
  foreach t in array array['shukyaku_brands','review_links','review_link_clicks','review_credits'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- 法人の分け方の台帳。画面から直接は読めない表なので「対象外」（見える範囲は gbp-api が判定）
insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', v.k, 'excluded', '集客。service_role だけが読み書き。見える法人・店の判定は Edge Function gbp-api'
  from (values
    ('gbp_connections','corporation_id'), ('gbp_oauth_states','corporation_id'), ('gbp_locations','store_id'),
    ('gbp_reviews','none'), ('gbp_templates','corporation_id'), ('gbp_posts','none'), ('gbp_audit','none'),
    ('shukyaku_brands','store_id'), ('review_links','none'), ('review_link_clicks','none'), ('review_credits','none')
  ) v(t, k)
on conflict (table_name) do nothing;

-- 定期の仕事は、Googleをつなぐ前でも「30日を超えた visitor_hash」があれば動かす（消すのは gbp-api の tick。cron は増やさない）
create or replace function public.gbp_tick_trigger() returns void
language plpgsql security definer set search_path to 'public', 'net', 'extensions'
as $$
declare
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text;
begin
  if not exists (select 1 from gbp_connections c join gbp_locations l on l.connection_id = c.id
                 where c.status = 'active' and l.enabled)
     and not exists (select 1 from review_link_clicks where visitor_hash is not null and clicked_at < now() - interval '30 days')
  then return; end if;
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

commit;
