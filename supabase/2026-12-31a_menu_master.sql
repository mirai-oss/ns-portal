-- レジ（ダイニー）の商品の一覧をしまう所と、メニューの決めごと（2026-12-31 社長「レジの商品が正本」）。流し直してもよい。戻しは 2026-12-31a_menu_master_rollback.sql
--   お店のパソコンの dinii-menu（毎朝 09:20）が、ダイニーのメニュー管理の画面から読んで、お店ごとに入れ替える
begin;
create table if not exists public.mnu_pos_items (
  store_id uuid not null references public.stores(id) on delete cascade,
  item_id uuid not null,                 -- ダイニーの商品の番号
  name text not null,                    -- お客様に見える名前
  shop_name text not null default '',    -- お店用の名前（売上の記録はこちら）
  category text not null default '',
  kind text not null check (kind in ('food','drink','lunch')),
  price integer not null check (price > 0), -- 税込。端数は切り捨て（お会計と同じ）
  visible boolean not null,              -- お客様の注文画面に出しているか
  note text not null default '',
  photo_url text,
  read_at timestamptz not null default now(),
  primary key (store_id, item_id)
);
alter table public.mnu_pos_items enable row level security;
revoke all on public.mnu_pos_items from anon, authenticated;
-- 媒体に載せないと人が決めた、レジの商品
create table if not exists public.mnu_off (
  store_id uuid not null references public.stores(id) on delete cascade,
  pos_key text not null check (length(pos_key) between 1 and 200),
  updated_by uuid, updated_at timestamptz not null default now(),
  primary key (store_id, pos_key)
);
alter table public.mnu_off enable row level security;
revoke all on public.mnu_off from anon, authenticated;
-- レジに無いが、媒体に載せておくと人が決めた品（pos_name は null）
alter table public.mnu_links add column if not exists keep boolean not null default false;

-- お店1つ分を入れ替える。前の半分より少ないときは、読み取りの失敗とみて入れない
create or replace function public.mnu_pos_save(p_store uuid, p_items jsonb) returns integer language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare n integer; was integer;
begin
  if jsonb_typeof(p_items) is distinct from 'array' then raise exception '商品の一覧の形が違います'; end if;
  perform pg_advisory_xact_lock(hashtextextended('mnu_pos_save' || p_store::text, 0));
  n := jsonb_array_length(p_items); select count(*) into was from mnu_pos_items where store_id = p_store;
  if n = 0 or n * 2 < was then raise exception '商品が急に減りました（前 % 件、今回 % 件）。入れ替えていません', was, n; end if;
  delete from mnu_pos_items where store_id = p_store;
  insert into mnu_pos_items (store_id, item_id, name, shop_name, category, kind, price, visible, note, photo_url)
    select p_store, x.item_id, x.name, coalesce(x.shop_name, ''), coalesce(x.category, ''), x.kind, x.price, x.visible, coalesce(x.note, ''), x.photo_url
      from jsonb_to_recordset(p_items) x(item_id uuid, name text, shop_name text, category text, kind text, price integer, visible boolean, note text, photo_url text);
  return n;
end $function$;
revoke all on function public.mnu_pos_save(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.mnu_pos_save(uuid, jsonb) to service_role;

-- 画面に渡す形: { 店: { at: 読んだ時刻, items: [{ n, s, c, k, p, v, note, photo, q: 60日で売れた数, d: 最後に売れた日 }] } }
create or replace function public.mnu_master(p_stores uuid[]) returns jsonb language sql stable security definer set search_path to 'public', 'pg_temp' as $function$
  with sold as (
    select store_id, item_name, sum(qty)::integer q, max(biz_date) d from kd_detail_item_daily
     where store_id = any(p_stores) and biz_date >= current_date - 60 and qty > 0 and sales_incl > 0 group by 1, 2
  )
  select coalesce(jsonb_object_agg(store_id, x), '{}'::jsonb) from (
    select i.store_id, jsonb_build_object('at', max(i.read_at), 'items', jsonb_agg(jsonb_build_object('n', i.name, 's', i.shop_name, 'c', i.category, 'k', i.kind, 'p', i.price, 'v', i.visible,
        'note', i.note, 'photo', i.photo_url is not null, 'q', coalesce(s.q, 0), 'd', s.d) order by i.category, i.name, i.item_id)) x
      from mnu_pos_items i left join lateral (select sum(q)::integer q, max(d) d from sold where sold.store_id = i.store_id and sold.item_name in (i.name, i.shop_name)) s on true
     where i.store_id = any(p_stores) group by 1) t
$function$;
revoke all on function public.mnu_master(uuid[]) from public, anon, authenticated;
grant execute on function public.mnu_master(uuid[]) to service_role;
commit;
