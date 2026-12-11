-- 段3のトリガーを外す（名前は ns_rt_ + md5(表|話題) の先頭12桁）。
do $$
declare r record;
begin
  for r in
    select * from (values
      ('public.expense_requests','ns:approvals'),('public.profile_change_requests','ns:approvals'),
      ('info.credential_change_requests','ns:approvals'),('info.credential_new_requests','ns:approvals')
    ) v(t, topic)
  loop
    execute format('drop trigger if exists %I on %s', 'ns_rt_' || substr(md5(r.t::regclass::text || '|' || r.topic), 1, 12), r.t);
  end loop;
end $$;
