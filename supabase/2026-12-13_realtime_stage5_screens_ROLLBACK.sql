-- 段5の合図トリガーだけを外す（話題が ns:masters / ns:cockpit / ns:bank / ns:storeadd のもの。他の段の ns_rt_ トリガーは触らない）
do $$
declare r record;
begin
  for r in
    select t.tgrelid::regclass as tbl, t.tgname
    from pg_trigger t
    where not t.tgisinternal and t.tgname like 'ns\_rt\_%'
      and pg_get_triggerdef(t.oid) ~ 'ns_rt_signal\(''ns:(masters|cockpit|bank|storeadd)''\)'
  loop
    execute format('drop trigger %I on %s', r.tgname, r.tbl);
  end loop;
end $$;
