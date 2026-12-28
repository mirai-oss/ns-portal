begin;
drop trigger if exists crs_plan_follow on public.crs_push_jobs;
drop function if exists public.crs_plan_follow();
commit;
