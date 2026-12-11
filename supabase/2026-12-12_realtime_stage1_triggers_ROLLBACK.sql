-- 段1のトリガーを外す（名前は ns_rt_ + md5先頭12桁。表と話題から計算して外す）。
do $$
declare r record;
begin
  for r in
    select * from (values
      ('public.hq_tasks','ns:tasks'),('public.hq_task_steps','ns:tasks'),('public.hq_notifications','ns:notifications'),
      ('public.cost_transfer_requests','ns:approvals'),('public.spot_labor_requests','ns:approvals'),('public.hr_change_requests','ns:approvals')
    ) v(t, topic)
  loop
    execute format('drop trigger if exists %I on %s', 'ns_rt_' || substr(md5(r.t::regclass::text || '|' || r.topic), 1, 12), r.t);
  end loop;
end $$;
