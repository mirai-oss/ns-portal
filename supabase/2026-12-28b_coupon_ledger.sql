-- クーポンの台帳（2026-12-28）。流し直してもよい（あれば作らない・create or replace だけ）
--   1行 = 1つのクーポン。u = 統一の内容、media = { 媒体: { no, own, vals, base } }（意味は media-fields.js の頭に書いてある）
--   媒体から新しい内容を読んだとき、だれかが媒体の方で直した欄は、台帳の方を追いつかせる（古い文で上書きしないため）
begin;
create table if not exists public.shp_coupons (
  id uuid primary key default gen_random_uuid(), brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  u jsonb not null check (jsonb_typeof(u) = 'object'), media jsonb not null check (jsonb_typeof(media) = 'object'),
  sort_order integer not null default 0, version integer not null default 1,
  updated_by uuid references public.users(id), created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create index if not exists shp_coupons_brand_ix on public.shp_coupons (brand_id, sort_order);
create table if not exists public.shp_coupon_log (id bigint generated always as identity primary key, coupon_id uuid, brand_id uuid not null, at timestamptz not null default now(), by_user uuid, before jsonb, after jsonb);
create index if not exists shp_coupon_log_ix on public.shp_coupon_log (brand_id, at desc);
alter table public.shp_coupons enable row level security; alter table public.shp_coupon_log enable row level security;
revoke all on public.shp_coupons, public.shp_coupon_log from public, anon, authenticated;
grant all on public.shp_coupons, public.shp_coupon_log to service_role;

-- 保存。p_id が空なら新しい行。先に直されていたら null。ほかの行に結んであった番号は、こちらへ移す（空になった行は消す。記録には残る）
create or replace function public.shp_coupon_save(p_brand uuid, p_id uuid, p_version integer, p_u jsonb, p_media jsonb, p_user uuid) returns jsonb language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare o public.shp_coupons; r public.shp_coupons; m text; n jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('shp_coupons:' || p_brand, 0));
  if p_id is not null then
    select * into o from shp_coupons where id = p_id and brand_id = p_brand for update;
    if not found or o.version <> p_version then return null; end if;
  end if;
  for m in select jsonb_object_keys(p_media) loop
    for r in select * from shp_coupons where brand_id = p_brand and id is distinct from p_id and media->m->>'no' = p_media->m->>'no' for update loop
      n := r.media - m;
      insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, p_brand, p_user, jsonb_build_object('u', r.u, 'media', r.media), jsonb_build_object('u', r.u, 'media', n));
      if n = '{}'::jsonb then delete from shp_coupons where id = r.id; else update shp_coupons set media = n, version = version + 1, updated_at = now(), updated_by = p_user where id = r.id; end if;
    end loop;
  end loop;
  if p_id is null then
    insert into shp_coupons (brand_id, u, media, updated_by, sort_order) values (p_brand, p_u, p_media, p_user, (select coalesce(max(sort_order), 0) + 1 from shp_coupons where brand_id = p_brand)) returning * into r;
  else
    update shp_coupons set u = p_u, media = p_media, version = version + 1, updated_at = now(), updated_by = p_user where id = p_id returning * into r;
  end if;
  insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, p_brand, p_user, case when p_id is null then null else jsonb_build_object('u', o.u, 'media', o.media) end, jsonb_build_object('u', r.u, 'media', r.media));
  return jsonb_build_object('id', r.id, 'version', r.version);
end $function$;

-- 媒体の今の内容 f に、台帳の1媒体分 x を追いつかせる
create or replace function public.shp_coupon_follow(x jsonb, f jsonb) returns jsonb language plpgsql immutable set search_path to 'public', 'pg_temp' as $function$
declare k text; n jsonb; own jsonb := coalesce(x->'own', '{}'); vals jsonb := coalesce(x->'vals', '{}'); base jsonb := coalesce(x->'base', '{}');
begin
  for k, n in select * from jsonb_each(f) loop
    if vals->k is not distinct from n then base := base || jsonb_build_object(k, n); -- 入れたい内容どおり
    elsif vals->k is not distinct from base->k then -- 直す予定が無かった欄が変わった = 媒体の方で直された
      if not (k in ('until', 'start') and coalesce(f->>'renew', '') in ('する', '自動更新', '表示しない')) then own := own || jsonb_build_object(k, n); end if; -- 自動で延びた期限は、その媒体だけの内容にしない
      vals := vals || jsonb_build_object(k, n); base := base || jsonb_build_object(k, n);
    end if;
  end loop;
  return x || jsonb_build_object('own', own, 'vals', vals, 'base', base);
end $function$;
create or replace function public.shp_coupon_seen() returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare r public.shp_coupons; c jsonb; x jsonb;
begin
  if jsonb_typeof(new.fields->'coupons') is distinct from 'array' then return new; end if;
  for r in select * from shp_coupons where brand_id = new.brand_id and media ? new.media for update loop
    select v into c from jsonb_array_elements(new.fields->'coupons') v where v->>'id' = r.media->new.media->>'no' limit 1;
    if c is null or jsonb_typeof(c->'f') is distinct from 'object' then continue; end if;
    x := shp_coupon_follow(r.media->new.media, c->'f');
    if x is distinct from r.media->new.media then update shp_coupons set media = media || jsonb_build_object(new.media, x) where id = r.id; end if;
  end loop;
  return new;
end $function$;
drop trigger if exists shp_coupon_seen on public.shp_current;
create trigger shp_coupon_seen after insert or update of fields on public.shp_current for each row execute function public.shp_coupon_seen();
revoke all on function public.shp_coupon_save(uuid, uuid, integer, jsonb, jsonb, uuid), public.shp_coupon_follow(jsonb, jsonb), public.shp_coupon_seen() from public, anon, authenticated;
grant execute on function public.shp_coupon_save(uuid, uuid, integer, jsonb, jsonb, uuid), public.shp_coupon_follow(jsonb, jsonb) to service_role;
commit;
