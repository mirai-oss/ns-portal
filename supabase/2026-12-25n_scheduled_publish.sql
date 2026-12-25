-- 決まった日に「予約ページに載せる」もできるようにし、鳥一代 新橋の得コース（ぐるなび 15番・1/1 から 4,400円）を 1/1 に予約ページへ載せる
--   （社長の了解 2026-12-25。今はメニューのページにだけ出ている）
--   expected（今の並び）と違っていたら、お店のパソコンの道具が止める
begin;
alter table public.crs_scheduled_changes add column if not exists kind text not null default 'update' check (kind in ('update', 'sort'));
alter table public.crs_scheduled_changes alter column media_course_id drop not null;
create unique index if not exists crs_scheduled_changes_sort_ux on public.crs_scheduled_changes (run_on, account_id) where kind = 'sort';

create or replace function public.crs_scheduled_run() returns int
language plpgsql security definer set search_path = public, pg_temp
as $f$
declare
  r public.crs_scheduled_changes;
  v_job uuid;
  n int := 0;
begin
  for r in select * from crs_scheduled_changes
            where queued_at is null and run_on <= (now() at time zone 'Asia/Tokyo')::date and run_on > (now() at time zone 'Asia/Tokyo')::date - 3
            order by run_on, (kind = 'sort'), account_id, media_course_id for update skip locked
  loop
    insert into crs_push_jobs (account_id, kind, course_id, media_course_id, changes, expected, status, created_at)
      values (r.account_id, r.kind, case when r.kind = 'update' then r.course_id end, r.media_course_id, r.changes, r.expected, 'queued', clock_timestamp())
      on conflict do nothing returning id into v_job;
    if v_job is not null then
      update crs_scheduled_changes set job_id = v_job, queued_at = now() where id = r.id;
      n := n + 1;
    end if;
    v_job := null;
  end loop;
  return n;
end $f$;

insert into public.crs_scheduled_changes (run_on, account_id, kind, changes, expected)
select date '2027-01-01', a.id, 'sort', jsonb_build_object('publish', true, 'order', '["15"]'::jsonb || o.ids), jsonb_build_object('order', o.ids)
  from public.crs_media_accounts a
  cross join lateral (select jsonb_agg(m.media_course_id order by (m.fields->>'__order')::int) ids from public.crs_media_current m where m.account_id = a.id and m.listed) o
 where a.media = 'gnavi' and a.ext_id = 'ga0r306' and not o.ids ? '15';
commit;
