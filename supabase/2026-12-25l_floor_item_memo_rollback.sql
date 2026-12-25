-- 戻し: 先に floor-api と floor.html を前の版に戻してから流す。台数とメモは消える
begin;
drop table if exists public.flr_dish_manuals;
delete from public.tenant_scope_registry where table_name = 'flr_dish_manuals';
alter table public.flr_items drop column if exists memo;
alter table public.flr_items drop column if exists qty;
commit;
