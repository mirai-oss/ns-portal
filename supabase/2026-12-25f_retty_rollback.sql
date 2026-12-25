-- 2026-12-25f_retty.sql の戻し。Retty のつなぎと読んだ値を消してから、前の形に戻す（社内情報管理の ID・パスワードと、台帳のコースは消さない）
begin;
delete from public.crs_push_jobs j using public.crs_media_accounts a where a.id = j.account_id and a.media = 'retty';
delete from public.crs_push_jobs j using public.crs_media_logins l where l.id = j.login_id and l.media = 'retty';
delete from public.crs_media_current c using public.crs_media_accounts a where a.id = c.account_id and a.media = 'retty';
delete from public.crs_media_accounts where media = 'retty';
delete from public.crs_media_found f using public.crs_media_logins l where l.id = f.login_id and l.media = 'retty';
delete from public.crs_media_logins where media = 'retty';
delete from public.crs_media_listings where media = 'retty';
delete from public.crs_photo_crops where media = 'retty';
delete from public.crs_publish_log where media = 'retty';
alter table public.crs_media_listings drop constraint if exists crs_media_listings_media_check;
alter table public.crs_media_listings add constraint crs_media_listings_media_check check (media in ('tabelog','hotpepper','gnavi'));
alter table public.crs_photo_crops drop constraint if exists crs_photo_crops_media_check;
alter table public.crs_photo_crops add constraint crs_photo_crops_media_check check (media in ('tabelog','hotpepper','gnavi'));
alter table public.crs_publish_log drop constraint if exists crs_publish_log_media_check;
alter table public.crs_publish_log add constraint crs_publish_log_media_check check (media in ('tabelog','hotpepper','gnavi'));
alter table public.crs_media_accounts drop constraint if exists crs_media_accounts_media_check;
alter table public.crs_media_accounts add constraint crs_media_accounts_media_check check (media in ('tabelog','hotpepper','gnavi'));
alter table public.crs_media_logins drop constraint if exists crs_media_logins_media_check;
alter table public.crs_media_logins add constraint crs_media_logins_media_check check (media in ('tabelog','hotpepper','gnavi'));
CREATE OR REPLACE FUNCTION public.crs_login_link(p_cred uuid, p_user uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  k info.credentials;
  v_media text; v_corp uuid; v_id uuid; v_label text;
begin
  if p_user is null then raise exception '人が分かりません'; end if;
  perform crs_info_as(p_user);
  select * into k from info.credentials where id = p_cred for update;
  if not found or not info.has_perm('id_pw') or not info.can_access_corp(k.corporation_id) then raise exception 'この登録は使えません'; end if;
  v_media := crs_info_media(k.service_name, k.login_url);
  if v_media is null or v_media not in ('tabelog','gnavi','hotpepper') or k.status = '解約済' then raise exception 'この登録は使えません'; end if;
  if btrim(coalesce(k.username,'')) = '' or not exists (select 1 from info.credential_secrets where credential_id = k.id and secret <> '') then
    raise exception 'ID かパスワードが空です';
  end if;
  select id into v_corp from corporations where legacy_info_id = k.corporation_id;
  if v_corp is null then raise exception 'この登録は使えません'; end if;
  select id into v_id from crs_media_logins where info_credential_id = k.id and is_active;
  if v_id is not null then return v_id; end if;
  select left(string_agg(s.name, '・' order by s.name), 60) into v_label from info.credential_stores cs join info.stores s on s.id = cs.store_id where cs.credential_id = k.id;
  insert into crs_media_logins (corporation_id, media, label, source, info_credential_id, id_hint, created_by)
  values (v_corp, v_media, coalesce(v_label, ''), 'info', k.id, left(btrim(k.username), 2) || '…', p_user)
  returning id into v_id;
  insert into info.audit_logs (user_id, action, target, detail) values (p_user, 'link_course_login', k.service_name, jsonb_build_object('credential_id', k.id, 'media', v_media));
  return v_id;
end $function$;
revoke all on function public.crs_login_link(uuid, uuid) from public, anon, authenticated;
grant execute on function public.crs_login_link(uuid, uuid) to service_role;

create or replace function public.crs_daily_read() returns integer
language plpgsql security definer set search_path = public, pg_temp
as $$
declare n integer;
begin
  insert into crs_push_jobs (account_id, kind, status)
  select a.id, 'read', 'queued'
    from crs_media_accounts a left join crs_media_logins l on l.id = a.login_id
   where a.is_active and a.media in ('tabelog','gnavi') and coalesce(l.status, 'ok') <> 'failed'
     and not exists (select 1 from crs_push_jobs j where j.account_id = a.id and j.kind = 'read' and j.status in ('queued','running'))
   order by a.media, a.id
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.crs_daily_read() from public, anon, authenticated;
commit;
