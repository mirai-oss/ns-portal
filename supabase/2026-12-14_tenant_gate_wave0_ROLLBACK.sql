-- 戻し: 段階2・波0で足したものを消す（既存には影響なし）。
begin;
drop function if exists public.tenant_scope_unregistered();
drop table if exists public.tenant_scope_registry;
drop function if exists public.my_user_ids();
drop function if exists public.my_store_ids();
commit;
