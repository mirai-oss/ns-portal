-- 2026-12-24m_login_from_info.sql の戻し。先に course-api と画面を前の版に戻してから流す。
-- 社内情報管理の登録は消さない・変えない。社内情報管理から使っていたログインは使えなくなる（コース管理で登録し直す）。つないだ看板は残る。
begin;
drop trigger if exists crs_info_changed on info.credentials;
drop trigger if exists crs_info_changed on info.credential_secrets;
drop function if exists public.crs_info_changed();
drop function if exists public.crs_login_put(uuid, uuid, text, text, text, text, text, uuid[], uuid);
drop function if exists public.crs_login_link(uuid, uuid);
drop function if exists public.crs_info_list(uuid);
drop function if exists public.crs_info_as(uuid);
drop function if exists public.crs_info_media(text, text);
update public.crs_media_accounts set login_id = null where login_id in (select id from public.crs_media_logins where source = 'info');
update public.crs_push_jobs set status = 'cancelled', finished_at = now() where kind = 'discover' and status = 'queued' and login_id in (select id from public.crs_media_logins where source = 'info');
-- 行は残し（仕事の記録が指しているため）、使えない印にする
update public.crs_media_logins set is_active = false, source = 'vault' where source = 'info';
alter table public.crs_media_logins drop column if exists info_credential_id;
alter table public.crs_media_logins drop constraint if exists crs_media_logins_source_check;
alter table public.crs_media_logins add constraint crs_media_logins_source_check check (source in ('vault','env'));
create or replace function public.crs_login_secret(p_job uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  j public.crs_push_jobs;
  r public.crs_media_logins;
  v text;
begin
  select * into j from crs_push_jobs where id = p_job;
  if not found or j.status <> 'running' then raise exception 'この仕事は実行中ではありません'; end if;
  select * into r from crs_media_logins where id = j.login_id and is_active;
  if not found then raise exception 'ログインがありません'; end if;
  if r.source = 'env' then return jsonb_build_object('source', 'env', 'login_type', r.login_type); end if;
  select decrypted_secret into v from vault.decrypted_secrets where id = r.secret_id;
  if v is null then raise exception 'ログインがありません'; end if;
  return jsonb_build_object('source', 'vault', 'login_type', r.login_type, 'login', v::jsonb->>'login', 'password', v::jsonb->>'password');
end $$;
commit;
