-- 媒体のメニューの値段を、レジに合わせて直す仕事（2026-12-30）。流し直してもよい。戻しは 2026-12-30b_menu_push_rollback.sql
--   仕事の種類 shop_menu: changes = { items: [{ kind, menu, head, name, from, to }] }（from = 頼んだときの媒体の値段。違っていたら、お店のパソコンは何もしない）
begin;
do $$ declare v text; f text; x text[]; begin
  alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_kind_check;
  alter table public.crs_push_jobs add constraint crs_push_jobs_kind_check check (kind in ('read','update','discover','sort','photo','shop_read','shop_update','shop_coupon','show','shop_menu'));
  alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_menu_ck;
  alter table public.crs_push_jobs add constraint crs_push_jobs_menu_ck check (kind <> 'shop_menu' or (account_id is not null and coalesce(jsonb_typeof(changes->'items'), '') = 'array'));
  -- 今の関数の、この文字の所だけを変える（ほかの所はそのまま）
  foreach x slice 1 in array array[
    ['crs_push_claim', '''shop_update'',''shop_coupon'') and status', '''shop_update'',''shop_coupon'',''shop_menu'') and status'],
    ['crs_push_claim', 'q.kind in (''shop_read'',''shop_update'',''shop_coupon'')', 'q.kind in (''shop_read'',''shop_update'',''shop_coupon'',''shop_menu'')'],
    ['crs_push_finish', 'j.kind in (''shop_read'',''shop_update'',''shop_coupon'')', 'j.kind in (''shop_read'',''shop_update'',''shop_coupon'',''shop_menu'')'],
    ['shp_request_read', 'r.kind in (''shop_read'',''shop_update'',''shop_coupon'')', 'r.kind in (''shop_read'',''shop_update'',''shop_coupon'',''shop_menu'')']] loop
    f := pg_get_functiondef((select p.oid from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = x[1]));
    if position(x[3] in f) > 0 then continue; end if;
    if (length(f) - length(replace(f, x[2], ''))) <> length(x[2]) then raise exception '% の中身がいつもと違います', x[1]; end if;
    v := replace(f, x[2], x[3]); execute v;
  end loop;
end $$;
-- 頼む。同じ媒体のメニューの仕事が、もう待っている・動いているときは null
create or replace function public.shp_menu_push(p_account uuid, p_items jsonb, p_user uuid) returns uuid language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare v uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then raise exception '直す品がありません'; end if;
  if exists (select 1 from crs_push_jobs where account_id = p_account and kind = 'shop_menu' and status in ('queued','running')) then return null; end if;
  insert into crs_push_jobs (account_id, kind, changes, created_by) values (p_account, 'shop_menu', jsonb_build_object('items', p_items), p_user) returning id into v;
  return v;
end $function$;
revoke all on function public.shp_menu_push(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.shp_menu_push(uuid, jsonb, uuid) to service_role;
-- レジの値段の読み方を直す（30a の mnu_register を置き換える。30a を流し直したら、これも流す）
--   レジの記録は「その日の売上 ÷ 売れた数」。コースの中身（0円や、割り振った金額）が混ざる日は、本当の値段より低くなる（高くはならない）。
--   そこで、コースの分類を除き、その品が売れた最近の14日のうち、2日以上で同じだった値段の、いちばん高い物を取る。無ければ、いちばん高い物。
--   ok = 半分以上の日がその値段（はっきりしている）。false の品は、画面で「確かめてください」と出す
create or replace function public.mnu_register(p_stores uuid[]) returns jsonb language sql stable security definer set search_path to 'public', 'pg_temp' as $function$
  with r as (
    select store_id, item_name, daypart = 'lunch' as l, category, biz_date, qty, round(sales_incl / qty)::integer u,
        dense_rank() over (partition by store_id, item_name, daypart = 'lunch' order by biz_date desc) dn
      from kd_detail_item_daily where store_id = any(p_stores) and biz_date >= current_date - 60 and qty > 0 and sales_incl > 0
       and coalesce(category, '') !~ '^(飲[)）]|[◆◇]|コース)' and item_name !~ '^([食飲][)）]|[◆◇])'
  ), a as (
    select store_id, item_name, l, sum(qty) q, count(distinct biz_date) filter (where dn <= 14) d, (array_agg(category order by biz_date desc))[1] c from r where u > 0 group by 1, 2, 3
  ), u as (
    select store_id, item_name, l, u, count(distinct biz_date) n from r where u > 0 and dn <= 14 group by 1, 2, 3, 4
  ), one as (
    select distinct on (store_id, item_name, l) * from u order by store_id, item_name, l, (n >= 2) desc, u desc
  )
  select coalesce(jsonb_object_agg(store_id, x), '{}'::jsonb) from (select a.store_id, jsonb_agg(jsonb_build_object('n', a.item_name, 'c', coalesce(a.c, ''), 'l', a.l, 'q', a.q, 'p', o.u, 'ok', o.n * 2 >= a.d) order by a.q desc) x
    from a join one o on o.store_id = a.store_id and o.item_name = a.item_name and o.l = a.l group by 1) s
$function$;
commit;
