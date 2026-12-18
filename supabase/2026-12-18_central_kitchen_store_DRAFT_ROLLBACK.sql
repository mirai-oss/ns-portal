-- 2026-12-18 担当B 【戻し・未適用】セントラルキッチンの切り替えを元に戻す
--  is_active を false に戻し、fl_thresholds_missing を元の定義に戻す。
--  切り替え後にセントラルキッチン向けに作られた本部タスク（hq_task_steps）があれば、別途、件数を見てから消す（この文では消さない）。
begin;
update public.stores set is_active = false where id='24bebfd7-3f2e-4774-8da7-a4b317dfab98' and location_type='central_kitchen';
CREATE OR REPLACE FUNCTION public.fl_thresholds_missing(p_ym text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public._fl_require_master();
  return coalesce((select jsonb_agg(jsonb_build_object('store_id', s.id, 'store_name', s.name,
           'missing', (select jsonb_agg(m.metric) from (values ('labor'),('food'),('fl')) m(metric)
                       where not exists (select 1 from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym and t.metric = m.metric))) order by s.sort_order, s.name)
         from public.stores s where s.is_active
           and (select count(*) from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym) < 3), '[]'::jsonb);
end $function$;
commit;
