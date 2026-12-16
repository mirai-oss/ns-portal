-- fl_thresholds_view を置き換え: FL比率に加えて、人件費率(labor)・原価率(food)の境界値も返す。
-- 返す形は「キーの追加」だけ（FL の excellent_max 等はそのまま）。権限は変えない。
create or replace function public.fl_thresholds_view(p_ym text) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x.j), '[]'::jsonb) from (
    select jsonb_strip_nulls(jsonb_build_object(
             'store_name', s.name,
             'aliases', coalesce((select jsonb_agg(a.alias) from public.store_aliases a where a.store_id = s.id and a.kind = 'name'), '[]'::jsonb),
             'excellent_max', max(t.excellent_max) filter (where t.metric = 'fl'),
             'normal_max',    max(t.normal_max)    filter (where t.metric = 'fl'),
             'warn_max',      max(t.warn_max)      filter (where t.metric = 'fl'),
             'labor', case when count(*) filter (where t.metric = 'labor') > 0 then jsonb_build_array(
                        max(t.excellent_max) filter (where t.metric = 'labor'), max(t.normal_max) filter (where t.metric = 'labor'), max(t.warn_max) filter (where t.metric = 'labor')) end,
             'food',  case when count(*) filter (where t.metric = 'food') > 0 then jsonb_build_array(
                        max(t.excellent_max) filter (where t.metric = 'food'), max(t.normal_max) filter (where t.metric = 'food'), max(t.warn_max) filter (where t.metric = 'food')) end
           )) as j
      from public.fl_rating_thresholds t
      join public.stores s on s.id = t.store_id
     where t.year_month = p_ym
       and exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (
             u.is_master or u.role in ('CEO', 'HQ', 'TEAM')
             or exists (select 1 from public.user_stores us where us.user_id = u.id and us.store_id = t.store_id)))
     group by s.id, s.name
  ) x
$$;
