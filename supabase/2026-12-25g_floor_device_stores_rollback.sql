-- 2026-12-25g_floor_device_stores.sql の戻し。先に floor-api を前の版に戻すこと
begin;
alter table public.flr_devices drop column if exists all_stores;
drop table if exists public.flr_viewers;
delete from public.tenant_scope_registry where table_name = 'flr_viewers';
commit;
