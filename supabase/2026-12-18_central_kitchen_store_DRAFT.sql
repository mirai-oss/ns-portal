-- 2026-12-18 担当B 【下書き・未適用】セントラルキッチンを営業中の店舗にする（社長OK後に適用）
--  ① stores の1行（セントラルキッチン）を is_active=true に。種別は central_kitchen のまま（旗2つ＝精算は触らない）
--  ② fl_thresholds_missing に「and s.location_type = 'store'」を1つ足す（ほかは本番の今の定義と同じ・権限もそのまま）
--  守り: 今の状態が「営業前・central_kitchen」でなければ止まる／関数が本番の今の定義と違えば止まる
begin;
do $g$
declare v_ok boolean; v_md5 text;
begin
  select (location_type='central_kitchen' and is_active=false and name='セントラルキッチン') into v_ok from public.stores where id='24bebfd7-3f2e-4774-8da7-a4b317dfab98';
  if v_ok is distinct from true then raise exception '前提が違います（セントラルキッチンが営業前でない）。止めます'; end if;
  select md5(pg_get_functiondef(p.oid)) into v_md5 from pg_proc p where p.proname='fl_thresholds_missing' and p.pronamespace='public'::regnamespace;
  if v_md5 is distinct from '08f108abeee806bd097a42d91df8453a' then raise exception 'fl_thresholds_missing が想定の定義と違います。止めます'; end if;
end $g$;
update public.stores set is_active = true where id='24bebfd7-3f2e-4774-8da7-a4b317dfab98' and location_type='central_kitchen' and is_active=false;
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
         from public.stores s where s.is_active and s.location_type = 'store'
           and (select count(*) from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym) < 3), '[]'::jsonb);
end $function$;

do $g$
begin
  if (select count(*) from public.stores where is_active) <> 14 then raise exception '切り替え後の営業中の店が14になりません。止めます'; end if;
end $g$;
commit;
