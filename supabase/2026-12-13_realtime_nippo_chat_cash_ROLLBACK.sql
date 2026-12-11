do $$
declare r record;
begin
  for r in
    select t.tgrelid::regclass as tbl, t.tgname
    from pg_trigger t
    where not t.tgisinternal and t.tgname like 'ns\_rt\_%'
      and pg_get_triggerdef(t.oid) ~ 'ns_rt_signal\(''ns:(chat|cash)''\)'
  loop
    execute format('drop trigger %I on %s', r.tgname, r.tbl);
  end loop;
end $$;
