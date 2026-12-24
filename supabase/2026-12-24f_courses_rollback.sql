-- 2026-12-24f_courses.sql の戻し（コースの台帳と反映の記録は消える。媒体に出した内容は変わらない。gbp_audit の記録は残す）
begin;
drop function if exists public.crs_course_save(jsonb, uuid);
drop table if exists public.crs_media_listings;
drop table if exists public.crs_dishes;
drop table if exists public.crs_courses;
drop table if exists public.crs_drink_plans;
delete from public.tenant_scope_registry where table_name in ('crs_drink_plans','crs_courses','crs_dishes','crs_media_listings');
commit;
