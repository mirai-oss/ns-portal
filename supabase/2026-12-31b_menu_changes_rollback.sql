-- 2026-12-31b_menu_changes.sql の戻し。先に shop-api を前の版に戻してから、これを流し、続けて 2026-12-31a_menu_master.sql を流す（mnu_pos_save・mnu_master が前の形に戻る）
begin;
delete from public.shp_current where media = 'google';
alter table public.shp_current drop constraint if exists shp_current_media_check;
alter table public.shp_current add constraint shp_current_media_check check (media in ('tabelog','hotpepper','gnavi','retty'));
drop table if exists public.mnu_pos_changes;
commit;
