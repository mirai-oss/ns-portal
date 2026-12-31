-- レジ（ダイニー）の商品が変わったことを残す（2026-12-31 社長「レジの金額が変わったら管理システムの画面にもその情報が出てきて」）。流し直してもよい。
--   31a を流し直したら、これも流す（mnu_pos_save と mnu_master を、ここで新しくしている）。戻しは 2026-12-31b_menu_changes_rollback.sql
begin;
create table if not exists public.mnu_pos_changes (
  id bigint generated always as identity primary key,
  store_id uuid not null references public.stores(id) on delete cascade,
  item_id uuid not null,
  what text not null check (what in ('price','new','stop')), -- 値段が変わった／新しく出た／出すのをやめた（一覧から消えた・注文画面から下げた）
  name text not null, category text not null default '', kind text not null check (kind in ('food','drink','lunch')),
  was integer, now integer,                                  -- 税込の値段（前・後）
  found_at timestamptz not null default now()                -- 気づいた時刻（毎朝の読み取り）
);
create index if not exists mnu_pos_changes_ix on public.mnu_pos_changes(store_id, found_at);
alter table public.mnu_pos_changes enable row level security;
revoke all on public.mnu_pos_changes from anon, authenticated;

-- メニューの読み取りに Google を足す（値を入れるのは shop-api だけ）
alter table public.shp_current drop constraint if exists shp_current_media_check;
alter table public.shp_current add constraint shp_current_media_check check (media in ('tabelog','hotpepper','gnavi','retty','google'));

-- お店1つ分を入れ替える。入れ替える前に、前との違いを残す（初めて読んだ日は残さない）
create or replace function public.mnu_pos_save(p_store uuid, p_items jsonb) returns integer language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare n integer; was integer;
begin
  if jsonb_typeof(p_items) is distinct from 'array' then raise exception '商品の一覧の形が違います'; end if;
  perform pg_advisory_xact_lock(hashtextextended('mnu_pos_save' || p_store::text, 0));
  n := jsonb_array_length(p_items); select count(*) into was from mnu_pos_items where store_id = p_store;
  if n = 0 or n * 2 < was then raise exception '商品が急に減りました（前 % 件、今回 % 件）。入れ替えていません', was, n; end if;
  if was > 0 then
    with a as (select item_id, name, category, kind, price, visible from mnu_pos_items where store_id = p_store),
         b as (select x.item_id, x.name, coalesce(x.category, '') category, x.kind, x.price, x.visible from jsonb_to_recordset(p_items) x(item_id uuid, name text, category text, kind text, price integer, visible boolean))
    insert into mnu_pos_changes (store_id, item_id, what, name, category, kind, was, now)
      select p_store, b.item_id, 'price', b.name, b.category, b.kind, a.price, b.price from a join b using (item_id) where a.price <> b.price
      union all select p_store, b.item_id, 'new', b.name, b.category, b.kind, null, b.price from b left join a using (item_id) where b.visible and a.visible is distinct from true
      union all select p_store, a.item_id, 'stop', a.name, a.category, a.kind, a.price, null from a left join b using (item_id) where a.visible and b.visible is distinct from true;
  end if;
  delete from mnu_pos_items where store_id = p_store;
  insert into mnu_pos_items (store_id, item_id, name, shop_name, category, kind, price, visible, note, photo_url)
    select p_store, x.item_id, x.name, coalesce(x.shop_name, ''), coalesce(x.category, ''), x.kind, x.price, x.visible, coalesce(x.note, ''), x.photo_url
      from jsonb_to_recordset(p_items) x(item_id uuid, name text, shop_name text, category text, kind text, price integer, visible boolean, note text, photo_url text);
  return n;
end $function$;
revoke all on function public.mnu_pos_save(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.mnu_pos_save(uuid, jsonb) to service_role;

-- 画面に渡す形: { 店: { at: 読んだ時刻, items: [{ i: 商品の番号, n, s, c, k, p, v, note, photo, q: 60日で売れた数, d: 最後に売れた日 }] } }
create or replace function public.mnu_master(p_stores uuid[]) returns jsonb language sql stable security definer set search_path to 'public', 'pg_temp' as $function$
  with sold as (
    select store_id, item_name, sum(qty)::integer q, max(biz_date) d from kd_detail_item_daily
     where store_id = any(p_stores) and biz_date >= current_date - 60 and qty > 0 and sales_incl > 0 group by 1, 2
  )
  select coalesce(jsonb_object_agg(store_id, x), '{}'::jsonb) from (
    select i.store_id, jsonb_build_object('at', max(i.read_at), 'items', jsonb_agg(jsonb_build_object('i', i.item_id, 'n', i.name, 's', i.shop_name, 'c', i.category, 'k', i.kind, 'p', i.price, 'v', i.visible,
        'note', i.note, 'photo', i.photo_url is not null, 'q', coalesce(s.q, 0), 'd', s.d) order by i.category, i.name, i.item_id)) x
      from mnu_pos_items i left join lateral (select sum(q)::integer q, max(d) d from sold where sold.store_id = i.store_id and sold.item_name in (i.name, i.shop_name)) s on true
     where i.store_id = any(p_stores) group by 1) t
$function$;
revoke all on function public.mnu_master(uuid[]) from public, anon, authenticated;
grant execute on function public.mnu_master(uuid[]) to service_role;
commit;
