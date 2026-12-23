-- 2026-12-23b_shukyaku_brands_links.sql の戻し。先に gbp-api を前の版に戻し、review-go を消してから流す。
-- 看板・口コミURL・開いた記録・推定の結果は消える（配ったQRは使えなくなる）。
begin;
create or replace function public.gbp_tick_trigger() returns void
language plpgsql security definer set search_path to 'public', 'net', 'extensions'
as $$
declare
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text;
begin
  if not exists (select 1 from gbp_connections c join gbp_locations l on l.connection_id = c.id
                 where c.status = 'active' and l.enabled) then return; end if;
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if coalesce(trim(v_secret), '') = '' then raise warning 'gbp_tick_trigger: 合言葉が未設定'; return; end if;
  perform net.http_post(
    url := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/gbp-api',
    headers := jsonb_build_object('Content-Type','application/json','apikey',c_anon,
      'Authorization','Bearer ' || c_anon,'x-notify-secret',trim(v_secret)),
    body := jsonb_build_object('action','tick'),
    timeout_milliseconds := 120000);
end $$;
revoke all on function public.gbp_tick_trigger() from public, anon, authenticated;

delete from public.tenant_scope_registry where table_name in
  ('gbp_connections','gbp_oauth_states','gbp_locations','gbp_reviews','gbp_templates','gbp_posts','gbp_audit',
   'shukyaku_brands','review_links','review_link_clicks','review_credits');
alter table public.gbp_locations drop column if exists brand_id;
alter table public.gbp_templates drop column if exists corporation_id;
drop table if exists public.review_credits;
drop table if exists public.review_link_clicks;
drop table if exists public.review_links;
drop table if exists public.shukyaku_brands;
commit;
