-- 集客のメニュー（2026-12-30）。流し直してもよい
--   媒体のメニューは shp_current.fields->'menus' に入る（毎朝の店舗情報の読み取りと一緒。形は ns-daily-import の lib/media/menu.js）
begin;
-- 人が決めた「媒体の料理名 = レジのこの商品」。pos_name が null = レジに無い物
create table if not exists public.mnu_links (
  store_id uuid not null references public.stores(id) on delete cascade,
  name_key text not null check (length(name_key) between 1 and 200),
  pos_name text check (length(pos_name) between 1 and 200),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (store_id, name_key)
);
alter table public.mnu_links enable row level security;
revoke all on public.mnu_links from anon, authenticated;

-- レジで売れた商品と、いちばん多い税込の単価（直近60日。直近14日を重く見るので、値上げの後は新しい値段になる）。0円（コースの中身など）は入れない
create or replace function public.mnu_register(p_stores uuid[]) returns jsonb language sql stable security definer set search_path to 'public', 'pg_temp' as $function$
  with r as (
    select store_id, item_name, daypart = 'lunch' as l, category, biz_date, qty, round(sales_incl / qty)::integer as u
      from kd_detail_item_daily where store_id = any(p_stores) and biz_date >= current_date - 60 and qty > 0 and sales_incl > 0 and coalesce(category, '') !~ '^飲[)）]'
  ), u as (
    select store_id, item_name, l, u, sum(qty) q, sum(qty * case when biz_date >= current_date - 14 then 10 else 1 end) w, (array_agg(category order by biz_date desc))[1] c from r where u > 0 group by 1, 2, 3, 4
  ), one as (
    select distinct on (store_id, item_name, l) store_id, item_name, l, u, c, sum(q) over (partition by store_id, item_name, l) q from u order by store_id, item_name, l, w desc, u desc
  )
  select coalesce(jsonb_object_agg(store_id, x), '{}'::jsonb) from (select store_id, jsonb_agg(jsonb_build_object('n', item_name, 'c', coalesce(c, ''), 'l', l, 'q', q, 'p', u) order by q desc) x from one group by store_id) s
$function$;
revoke all on function public.mnu_register(uuid[]) from public, anon, authenticated;
grant execute on function public.mnu_register(uuid[]) to service_role;
commit;
