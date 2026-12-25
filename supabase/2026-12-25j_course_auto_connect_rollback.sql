-- つないだお店（crs_media_accounts）は残る。外すときは画面の「外す」で
select cron.unschedule('crs-auto-connect');
drop function if exists public.crs_auto_connect();
drop table if exists public.crs_auto_seen;
delete from public.tenant_scope_registry where table_name = 'crs_auto_seen';
