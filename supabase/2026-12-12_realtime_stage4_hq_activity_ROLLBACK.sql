-- hq_task_activity の合図トリガー(ns_rt_ で始まるもの)を外す
do $$
declare r record;
begin
  for r in select tgname from pg_trigger where tgrelid = 'public.hq_task_activity'::regclass and tgname like 'ns\_rt\_%' and not tgisinternal loop
    execute format('drop trigger %I on public.hq_task_activity', r.tgname);
  end loop;
end $$;
