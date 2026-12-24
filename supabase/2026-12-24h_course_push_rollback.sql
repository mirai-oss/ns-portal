-- 2026-12-24h_course_push.sql の戻し（読んだ食べログの値と、仕事の記録は消える。食べログに出した内容は変わらない）
-- 先に、お店のパソコンの TABELOG_COURSE_JOBS を外し、course-api を前の版に戻してから流す。
begin;
drop function if exists public.crs_push_claim(text, boolean);
drop function if exists public.crs_push_heartbeat(uuid, text);
drop function if exists public.crs_push_finish(uuid, boolean, jsonb, text, text, jsonb);
drop table if exists public.crs_media_current;
drop table if exists public.crs_push_jobs;
drop table if exists public.crs_media_accounts;
delete from public.tenant_scope_registry where table_name in ('crs_media_accounts', 'crs_push_jobs', 'crs_media_current');
commit;
