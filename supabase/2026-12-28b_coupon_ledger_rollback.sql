-- 2026-12-28b を戻す。台帳の表は、書いた内容が消えるので残す（消すときは、中身を確かめてから手で drop table）
begin;
drop trigger if exists shp_coupon_seen on public.shp_current;
drop function if exists public.shp_coupon_seen();
drop function if exists public.shp_coupon_follow(jsonb, jsonb);
drop function if exists public.shp_coupon_save(uuid, uuid, integer, jsonb, jsonb, uuid);
commit;
