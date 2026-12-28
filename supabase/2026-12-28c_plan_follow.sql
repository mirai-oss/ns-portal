-- 決まった日に入れる予定（crs_scheduled_changes）を、今日の直しに合わせる（2026-12-28）
--   予定には「その日に媒体に入っているはずの値（expected）」があり、違うと「ほかの人が直した」とみなして止まる。
--   管理システムから今日入れた分で値が変わったときは、expected も新しい値にする。
--   人が媒体の画面で直接直した分は、今までどおり止まる（上書きしない）
-- 流し直し可
begin;

create or replace function public.crs_plan_follow() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $f$
begin
  update crs_scheduled_changes s
     set expected = s.expected || x.now
    from (select c.id, jsonb_object_agg(k.key, coalesce(new.result->'fields'->>k.key, new.changes->>k.key)) as now
            from crs_scheduled_changes c, jsonb_object_keys(c.changes) k(key)
           where c.account_id = new.account_id and c.media_course_id = new.media_course_id and c.kind = 'update' and c.queued_at is null
             and new.changes ? k.key
           group by c.id) x
   where s.id = x.id;
  return new;
end $f$;
revoke all on function public.crs_plan_follow() from public, anon, authenticated;

drop trigger if exists crs_plan_follow on public.crs_push_jobs;
create trigger crs_plan_follow after update of status on public.crs_push_jobs
  for each row when (new.kind = 'update' and new.status = 'done' and old.status is distinct from 'done')
  execute function public.crs_plan_follow();

commit;
