-- 現場の画面 第1段の戻し。提供の記録も消えるので、残したいときは先に書き出す
begin;
drop function if exists public.flr_pair(text,text);
drop function if exists public.flr_remove(uuid,uuid);
drop function if exists public.flr_set_course(uuid,uuid,uuid);
drop function if exists public.flr_start(uuid,uuid,date,text,text,int,text,uuid,timestamptz,uuid,uuid);
drop function if exists public.flr_copy_dishes(uuid,uuid);
drop table if exists public.flr_items, public.flr_visits, public.flr_course_names, public.flr_pair_fails, public.flr_devices;
delete from public.tenant_scope_registry where table_name in ('flr_devices','flr_pair_fails','flr_course_names','flr_visits','flr_items');
commit;
