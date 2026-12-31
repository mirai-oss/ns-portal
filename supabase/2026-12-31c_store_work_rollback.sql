-- 戻し: 先に store.html・store-hq.html を外し、store-work を止めてから。記録も消えるので、残したいときは先に書き出す。写真の置き場（store-work）は残す
begin;
drop function if exists public.stw_pin(uuid,text,boolean,uuid);
drop table if exists public.stw_pins, public.stw_request_log, public.stw_requests, public.stw_fault_log, public.stw_faults, public.stw_closes, public.stw_records, public.stw_items, public.stw_due, public.stw_lists, public.stw_stores;
delete from public.tenant_scope_registry where table_name like 'stw\_%';
commit;
