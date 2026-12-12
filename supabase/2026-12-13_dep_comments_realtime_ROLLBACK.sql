do $$ declare r record; begin
  for r in select tgname, tgrelid::regclass::text rel from pg_trigger where not tgisinternal and tgrelid = 'public.settle_deposit_comments'::regclass and tgname ilike '%ns_rt%' loop
    execute format('drop trigger %I on %s', r.tgname, r.rel);
  end loop; end $$;
