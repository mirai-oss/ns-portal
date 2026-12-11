do $$
declare r record;
begin
  for r in
    select t.tgrelid::regclass as tbl, t.tgname
    from pg_trigger t
    where not t.tgisinternal and t.tgname like 'ns\_rt\_%'
      and t.tgrelid in (to_regclass('public.export_history'), to_regclass('public.tpl_media_alias'), to_regclass('public.ar_receivables'))
  loop
    execute format('drop trigger %I on %s', r.tgname, r.tbl);
  end loop;
end $$;
