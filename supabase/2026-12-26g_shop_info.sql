-- 2026-12-26 店舗情報の正本（看板ごとに1つ）。ここを直すと、各媒体との違いが出て、まとめて反映できるようにする
--   shp_shops   = 共通の情報（正式な店名・住所・電話・営業時間・行き方・ホームページ）
--   shp_media   = 媒体ごとに変える物（飾りの付いた店名・店名の前後の言葉・行き方の言い回し）。空なら共通を使う
--   shp_current = 媒体に今出ている内容（読んだ物）
--   shp_log     = 直した記録（前の内容も残す）
-- 触れるのはサーバー（shop-api・お店のパソコン）だけ。画面から直接は読めない
create table if not exists public.shp_shops (
  brand_id uuid primary key references public.shukyaku_brands(id) on delete cascade,
  official_name text not null default '',
  kana text not null default '',
  postal_code text not null default '',
  address text not null default '',
  building text not null default '',
  tel text not null default '',
  access text not null default '',
  hours jsonb not null default '[]'::jsonb check (jsonb_typeof(hours) = 'array'),
  holiday text not null default '',
  hours_note text not null default '',
  site_url text not null default '',
  version integer not null default 1,
  updated_by uuid references public.users(id),
  updated_at timestamptz not null default now()
);
create table if not exists public.shp_media (
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  media text not null check (media in ('tabelog','hotpepper','gnavi','retty')),
  name text not null default '',
  name_before text not null default '',
  name_after text not null default '',
  access text not null default '',
  primary key (brand_id, media)
);
create table if not exists public.shp_current (
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  media text not null check (media in ('tabelog','hotpepper','gnavi','retty')),
  fields jsonb not null check (jsonb_typeof(fields) = 'object'),
  read_at timestamptz not null default now(),
  primary key (brand_id, media)
);
create table if not exists public.shp_log (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  before jsonb not null,
  after jsonb not null,
  by_user uuid references public.users(id),
  at timestamptz not null default now()
);
create index if not exists shp_log_brand on public.shp_log (brand_id, at desc);
alter table public.shp_shops enable row level security;
alter table public.shp_media enable row level security;
alter table public.shp_current enable row level security;
alter table public.shp_log enable row level security;
revoke all on public.shp_shops, public.shp_media, public.shp_current, public.shp_log from anon, authenticated;

create or replace function public.shp_snapshot(p_brand uuid) returns jsonb
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select jsonb_build_object(
    'shop', (select to_jsonb(s) - 'brand_id' - 'updated_by' - 'updated_at' - 'version' from shp_shops s where s.brand_id = p_brand),
    'media', coalesce((select jsonb_object_agg(m.media, to_jsonb(m) - 'brand_id' - 'media') from shp_media m where m.brand_id = p_brand), '{}'::jsonb))
$$;

-- 保存。中身の点検は shop-api がする。版が違えば（ほかの人が先に直していれば）何もしないで null を返す
create or replace function public.shp_save(p_brand uuid, p_version integer, p_shop jsonb, p_media jsonb, p_user uuid) returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
declare v_before jsonb; v_now integer; v_new integer; k text;
begin
  perform pg_advisory_xact_lock(hashtextextended('shp:' || p_brand::text, 0));
  select version into v_now from shp_shops where brand_id = p_brand;
  if coalesce(v_now, 0) <> p_version then return null; end if;
  v_before := shp_snapshot(p_brand);
  insert into shp_shops as s (brand_id, official_name, kana, postal_code, address, building, tel, access, hours, holiday, hours_note, site_url, version, updated_by, updated_at)
  values (p_brand, p_shop->>'official_name', p_shop->>'kana', p_shop->>'postal_code', p_shop->>'address', p_shop->>'building', p_shop->>'tel', p_shop->>'access',
          p_shop->'hours', p_shop->>'holiday', p_shop->>'hours_note', p_shop->>'site_url', 1, p_user, now())
  on conflict (brand_id) do update set official_name = excluded.official_name, kana = excluded.kana, postal_code = excluded.postal_code, address = excluded.address,
    building = excluded.building, tel = excluded.tel, access = excluded.access, hours = excluded.hours, holiday = excluded.holiday, hours_note = excluded.hours_note,
    site_url = excluded.site_url, version = s.version + 1, updated_by = excluded.updated_by, updated_at = now()
  returning version into v_new;
  for k in select jsonb_object_keys(p_media) loop
    insert into shp_media (brand_id, media, name, name_before, name_after, access)
    values (p_brand, k, p_media->k->>'name', p_media->k->>'name_before', p_media->k->>'name_after', p_media->k->>'access')
    on conflict (brand_id, media) do update set name = excluded.name, name_before = excluded.name_before, name_after = excluded.name_after, access = excluded.access;
  end loop;
  insert into shp_log (brand_id, before, after, by_user) values (p_brand, v_before, shp_snapshot(p_brand), p_user);
  return v_new;
end $$;
revoke all on function public.shp_snapshot(uuid), public.shp_save(uuid, integer, jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.shp_snapshot(uuid), public.shp_save(uuid, integer, jsonb, jsonb, uuid) to service_role;
grant all on public.shp_shops, public.shp_media, public.shp_current, public.shp_log to service_role;
