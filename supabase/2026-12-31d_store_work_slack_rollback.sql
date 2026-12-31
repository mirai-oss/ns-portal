-- 戻し: 止めるだけなら app_settings.store_work_slack の requests・notices を false に。表まで消すときは、先に store-work を前の版へ
begin;
select cron.unschedule('stw-tick');
drop function if exists public.stw_tick_trigger();
drop table if exists public.stw_slack, public.stw_off;
alter table public.stw_stores drop column if exists slack_key;
delete from public.tenant_scope_registry where table_name in ('stw_slack','stw_off');
delete from public.app_settings where key = 'store_work_slack';
update public.slack_channels set is_active = false where channel_key = 'store.fault';
commit;
