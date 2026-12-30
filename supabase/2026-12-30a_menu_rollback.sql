begin;
drop function if exists public.mnu_register(uuid[]);
drop table if exists public.mnu_links;
update public.shp_current set fields = fields - 'menus' where fields ? 'menus';
commit;
