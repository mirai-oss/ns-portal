begin;
drop function if exists public.hq_pending_by_corp();
drop function if exists public.active_corp_set(uuid);
drop function if exists public.active_corp_get();
drop function if exists public.my_switchable_corps();
drop table if exists public.user_active_corp;
drop function if exists public.is_group_viewer();
commit;
