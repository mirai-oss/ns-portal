-- 目標のDB化の取り消し（関数とトリガーを外す。データ・2表は触らない）
drop function if exists public.target_save(text,text,jsonb,numeric,numeric,numeric,numeric,numeric);
drop function if exists public.target_day_set(text,date,numeric);
drop function if exists public._target_can_edit(uuid);
-- トリガーは ns_rt_attach が付けた名前を調べて外す
do $$ declare r record; begin
  for r in select tgname, tgrelid::regclass::text rel from pg_trigger where not tgisinternal and tgrelid in ('public.dash_sales_target_daily'::regclass,'public.dash_target_monthly'::regclass) and tgname ilike '%ns_rt%' loop
    execute format('drop trigger %I on %s', r.tgname, r.rel);
  end loop; end $$;
