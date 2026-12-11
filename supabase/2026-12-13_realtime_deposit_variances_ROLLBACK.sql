do $$
declare r record;
begin
  for r in select tgname from pg_trigger where tgrelid = 'public.deposit_variances'::regclass and tgname like 'ns\_rt\_%' and not tgisinternal loop
    execute format('drop trigger %I on public.deposit_variances', r.tgname);
  end loop;
end $$;
