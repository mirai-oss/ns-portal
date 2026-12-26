-- 注意: 登録した店舗情報と、直した記録も消える
drop function if exists public.shp_save(uuid, integer, jsonb, jsonb, uuid);
drop function if exists public.shp_snapshot(uuid);
drop table if exists public.shp_log;
drop table if exists public.shp_current;
drop table if exists public.shp_media;
drop table if exists public.shp_shops;
