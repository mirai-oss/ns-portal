-- 2026-12-29a_course_show.sql の戻し。show の仕事が待っていれば先に取り消す（終わった記録は消さない）
begin;
drop trigger if exists crs_show_done on public.crs_push_jobs;
drop function if exists public.crs_show_done();
update public.crs_push_jobs set status = 'cancelled', finished_at = now() where kind = 'show' and status = 'queued';
drop index if exists public.crs_push_jobs_one_show_ix;
-- crs_push_claim・crs_push_finish に足した 'show' と、種類の制約は、残しても何も起きない
commit;
