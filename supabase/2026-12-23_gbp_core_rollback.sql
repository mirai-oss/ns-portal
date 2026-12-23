-- 2026-12-23_gbp_core.sql の戻し（つないだ情報・下書き・予約投稿も消える。Google側の口コミ・投稿は消えない）
begin;
do $$ begin if exists (select 1 from cron.job where jobname='gbp-tick') then perform cron.unschedule('gbp-tick'); end if; end $$;
drop function if exists public.gbp_tick_trigger();
drop table if exists public.gbp_audit, public.gbp_posts, public.gbp_templates, public.gbp_reviews, public.gbp_locations, public.gbp_oauth_states, public.gbp_connections;
commit;
-- 写真の置き場 gbp-media は、中身を確かめてから管理画面で消す
