-- 2026-12-31a_menu_master.sql の戻し。先に shop-api を前の版に戻してから流す（人が決めた「載せない」「載せておく」は消える）
begin;
drop function if exists public.mnu_master(uuid[]);
drop function if exists public.mnu_pos_save(uuid, jsonb);
drop table if exists public.mnu_off;
drop table if exists public.mnu_pos_items;
alter table public.mnu_links drop column if exists keep;
commit;
