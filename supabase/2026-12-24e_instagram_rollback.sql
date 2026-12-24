-- 2026-12-24e_instagram.sql の戻し（つないだ接続と投稿の記録は消える。Instagramに出た投稿は消えない。gbp_audit の記録は残す）
begin;
do $$
begin
  if exists (select 1 from cron.job where jobname = 'ig-tick') then perform cron.unschedule('ig-tick'); end if;
end $$;
drop function if exists public.ig_tick_trigger();
drop table if exists public.ig_posts;
drop table if exists public.ig_oauth_states;
drop table if exists public.ig_accounts;
delete from public.tenant_scope_registry where table_name in ('ig_accounts','ig_oauth_states','ig_posts');
commit;
