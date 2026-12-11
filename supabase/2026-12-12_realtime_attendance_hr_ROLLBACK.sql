-- 戻し方: 付けた合図トリガー 3 本を外す（名前は ns_rt_ + md5(表名|話題) の先頭 12 桁）。
do $$
declare t text;
begin
  foreach t in array array['sf_attendance_requests','sf_attendance_request_events','hr_change_forms'] loop
    execute format('drop trigger if exists %I on public.%I',
      'ns_rt_' || substr(md5(t || '|ns:approvals'), 1, 12), t);
  end loop;
end $$;
