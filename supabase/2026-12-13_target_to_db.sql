-- 2026-12-13 担当A: 目標（日別売上目標・月次目標）の保存先を スプレッドシート → Supabase に切り替える（スプレッドシート脱却・社長OK）。
-- 背景: これまでは GAS(saveTargets/saveTargetDay)がシート(DB_目標・DB_目標月次)へ書き、dash-sync がシート→dash_sales_target_daily / dash_target_monthly へ写していた。
--   画面の読み込みはすでに kd（この2表が元）。→ この2表を直接書く RPC を作り、dash-sync の目標の写しを止める（別途 EF 配置）。
-- 意味づけはGASと同じ: 日別=月×店舗を置き換え（空・0以下の日は行なし）／月次=PA・社員・原価率・ダイニー・口コミのどれか>0なら1行（全部空/0なら行を消す）。
-- 権限: マスター・CEO・HQ・TEAM は全店、TENCHO は担当店のみ（GASの scopeAllows_ と同じ考え方）。合図 ns:target は2表のトリガー（ns_rt_attach）。
-- 【rollback】supabase/2026-12-13_target_to_db_ROLLBACK.sql
create or replace function public._target_can_edit(p_store uuid) returns boolean
language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.users u where u.id = auth.uid() and u.is_active
    and (u.is_master or u.role = any (array['CEO','HQ','TEAM'])
         or (u.role = 'TENCHO' and exists (select 1 from public.user_stores us where us.user_id = u.id and us.store_id = p_store))))
$$;

create or replace function public.target_save(p_store_name text, p_month text, p_daily jsonb, p_pa numeric, p_emp numeric, p_cost numeric, p_dinii numeric, p_review numeric)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store uuid; v_first date; v_next date; a jsonb; v_day int; v_val numeric; v_n int := 0; v_m boolean;
begin
  if p_month !~ '^\d{4}-\d{2}$' then raise exception '年月が不正です'; end if;
  select id into v_store from public.stores where name = p_store_name limit 1;
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  if not public._target_can_edit(v_store) then raise exception 'この店舗の目標を編集する権限がありません'; end if;
  v_first := (p_month || '-01')::date; v_next := (v_first + interval '1 month')::date;
  delete from public.dash_sales_target_daily where store_id = v_store and biz_date >= v_first and biz_date < v_next;
  for a in select * from jsonb_array_elements(coalesce(p_daily, '[]'::jsonb)) loop
    v_day := (a->>0)::int; v_val := nullif(a->>1, '')::numeric;
    if v_val is null or not (v_val > 0) then continue; end if;
    if v_day < 1 or v_first + (v_day - 1) >= v_next then continue; end if;
    insert into public.dash_sales_target_daily (store_id, biz_date, sales_target, updated_at) values (v_store, v_first + (v_day - 1), v_val, now())
      on conflict (store_id, biz_date) do update set sales_target = excluded.sales_target, updated_at = now();
    v_n := v_n + 1;
  end loop;
  v_m := coalesce(p_pa,0) > 0 or coalesce(p_emp,0) > 0 or coalesce(p_cost,0) > 0 or coalesce(p_dinii,0) > 0 or coalesce(p_review,0) > 0;
  if v_m then
    insert into public.dash_target_monthly (store_id, ym, pa_rate, emp_rate, cost_rate, dinii_target, review_target, updated_at)
    values (v_store, v_first, coalesce(p_pa,0), coalesce(p_emp,0), coalesce(p_cost,0), coalesce(p_dinii,0), coalesce(p_review,0), now())
    on conflict (store_id, ym) do update set pa_rate = excluded.pa_rate, emp_rate = excluded.emp_rate, cost_rate = excluded.cost_rate,
      dinii_target = excluded.dinii_target, review_target = excluded.review_target, updated_at = now();
  else
    delete from public.dash_target_monthly where store_id = v_store and ym = v_first;
  end if;
  return jsonb_build_object('ok', true, 'dailyRows', v_n, 'monthly', v_m);
end $$;

create or replace function public.target_day_set(p_store_name text, p_date date, p_goal numeric)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store uuid;
begin
  if p_date is null then raise exception '日付が不正です'; end if;
  select id into v_store from public.stores where name = p_store_name limit 1;
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  if not public._target_can_edit(v_store) then raise exception 'この店舗の目標を編集する権限がありません'; end if;
  if coalesce(p_goal, 0) > 0 then
    insert into public.dash_sales_target_daily (store_id, biz_date, sales_target, updated_at) values (v_store, p_date, p_goal, now())
      on conflict (store_id, biz_date) do update set sales_target = excluded.sales_target, updated_at = now();
  else
    delete from public.dash_sales_target_daily where store_id = v_store and biz_date = p_date;
  end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public._target_can_edit(uuid), public.target_save(text,text,jsonb,numeric,numeric,numeric,numeric,numeric), public.target_day_set(text,date,numeric) from public, anon;
grant execute on function public.target_save(text,text,jsonb,numeric,numeric,numeric,numeric,numeric), public.target_day_set(text,date,numeric) to authenticated;
grant execute on function public._target_can_edit(uuid) to authenticated;

select public.ns_rt_attach('public.dash_sales_target_daily', 'ns:target');
select public.ns_rt_attach('public.dash_target_monthly', 'ns:target');
