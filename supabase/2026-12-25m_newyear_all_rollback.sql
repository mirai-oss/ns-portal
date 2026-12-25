-- 2026-12-25m の取り消し（2027-01-01 より前だけ）。1月からの行を消し、12月の行の終わりを空に戻す
begin;
do $$ begin
  if (now() at time zone 'Asia/Tokyo')::date >= date '2027-01-01' then raise exception '始まったあとは、これでは戻せません'; end if;
end $$;
select cron.unschedule(jobid) from cron.job where jobname = 'crs-scheduled-run';
drop function if exists public.crs_scheduled_run();
drop table if exists public.crs_scheduled_changes;
delete from public.tenant_scope_registry where table_name = 'crs_scheduled_changes';
update public.crs_courses o set apply_to = null, version = version + 1
  where o.apply_to = '2026-12-31' and exists (select 1 from public.crs_courses n where n.family_id = o.family_id and n.apply_from = '2027-01-01');
delete from public.crs_courses where apply_from = '2027-01-01';
commit;
