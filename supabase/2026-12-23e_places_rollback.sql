-- 戻し: 2026-12-23e_places.sql（この機能で足した物だけ消す。stores・会社・売上などは変えない）
-- 先にポータルの項目と Edge Function place-history を戻してから流す。人が直した住所・昔の店・変更の記録は消える。
begin;
drop function if exists public.place_history(uuid);
drop table if exists public.place_tenants;
drop table if exists public.places;
drop table if exists public.place_log;
drop function if exists public.place_tenants_guard();
drop function if exists public.place_log_write();
delete from public.tenant_scope_registry where table_name in ('places','place_tenants','place_log');
commit;
