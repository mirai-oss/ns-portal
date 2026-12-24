-- 2026-12-24j_course_photos.sql の戻し（写真の一覧と切り抜きの記録は消える。置き場の写真と、媒体に出した内容は変わらない）
-- 先に、course-api と画面を前の版に戻してから流す。
begin;
drop table if exists public.crs_photo_crops;
drop table if exists public.crs_photos;
delete from public.tenant_scope_registry where table_name in ('crs_photos', 'crs_photo_crops');
commit;
