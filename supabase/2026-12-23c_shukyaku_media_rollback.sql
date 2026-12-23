-- 戻し: 2026-12-23c_shukyaku_media.sql（この機能で足した物だけ消す。pl_entries・ad_costs・予約は変えない）
-- 先に Edge Function shukyaku-ads を使う画面を戻してから流す。人が選んだ看板・媒体の記録は消える。
begin;
drop function if exists public.shukyaku_ads_month(uuid[], text, text);
drop table if exists public.shukyaku_pl_brand;
drop table if exists public.shukyaku_media_alias;
drop table if exists public.shukyaku_media;
delete from public.tenant_scope_registry where table_name in ('shukyaku_media','shukyaku_media_alias','shukyaku_pl_brand');
commit;
