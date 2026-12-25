-- 2026-12-25b_hotpepper.sql を戻す。ホットペッパーのログインと仕事が残っているときは、先に消してよいか確かめる（自動では消さない）
begin;
drop function if exists public.crs_hotpepper_queue(text[]);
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
  if v_media is null or v_media not in ('tabelog','gnavi') or k.status = '解約済' then raise exception 'この登録は使えません'; end if;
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

CREATE OR REPLACE FUNCTION public.crs_push_claim(p_worker text, p_write boolean, p_write_media text[] DEFAULT NULL::text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  j public.crs_push_jobs;
  a public.crs_media_accounts;
  l public.crs_media_logins;
  v_id uuid;
begin
  -- 同時に2台が取りに来ても、同じログインの仕事を2つ渡さないように、1台ずつ順に取る
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  update crs_push_jobs set status = 'failed', error_kind = 'unknown', error = '媒体の画面で、入ったかどうかを確かめてください', finished_at = now()
   where kind in ('update','sort','photo') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';
  update crs_push_jobs set
      status = case when attempts < 3 then 'queued' else 'failed' end,
      error_kind = case when attempts < 3 then null else 'timeout' end,
      error = case when attempts < 3 then null else '読み取りが途中で止まりました' end,
      finished_at = case when attempts < 3 then null else now() end
   where kind in ('read','discover') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';

  loop
    select q.id into v_id from crs_push_jobs q
      left join crs_media_accounts x on x.id = q.account_id
      left join crs_media_logins y on y.id = case when q.kind = 'discover' then q.login_id else x.login_id end
     where q.status = 'queued'
       -- 同じログインの仕事を、同時に2つ実行しない
       and not exists (select 1 from crs_push_jobs r where r.status = 'running' and r.login_id is not distinct from y.id)
       and case
       when p_write_media is null then
         q.kind in ('read','update') and x.media = 'tabelog' and coalesce(y.source, 'env') = 'env' and (q.kind = 'read' or coalesce(p_write, false))
       else -- update・sort・photo は、その媒体に書いてよいときだけ
         q.kind in ('read','discover')
         or (x.media = 'tabelog' and coalesce(p_write, false))
         or (x.media = 'gnavi' and 'gnavi' = any(p_write_media))
       end
     order by q.created_at for update of q skip locked limit 1;
    if v_id is null then return jsonb_build_object('job', null); end if;
    select * into j from crs_push_jobs where id = v_id;
    a := null; l := null;
    if j.kind <> 'discover' then
      select * into a from crs_media_accounts where id = j.account_id;
      if not coalesce(a.is_active, false) then
        update crs_push_jobs set status = 'failed', error_kind = 'other', error = 'このアカウントは使っていません', finished_at = now() where id = j.id;
        continue;
      end if;
      j.login_id := a.login_id;
    end if;
    if j.login_id is not null then
      select * into l from crs_media_logins where id = j.login_id;
      if l.status = 'failed' or not coalesce(l.is_active, false) then
        update crs_push_jobs set status = 'failed', error_kind = 'auth_expired', error = 'ID かパスワードを確かめてください', finished_at = now() where id = j.id;
        continue;
      end if;
    end if;
    update crs_push_jobs set status = 'running', login_id = j.login_id, attempts = attempts + 1, started_at = now(), heartbeat_at = now(),
        result = jsonb_build_object('worker', left(coalesce(p_worker, ''), 100))
     where id = j.id returning * into j;
    return jsonb_build_object('job', to_jsonb(j) || jsonb_build_object('ext_id', a.ext_id, 'media', coalesce(a.media, l.media), 'login_id', j.login_id));
  end loop;
end $function$;
revoke all on function public.crs_push_claim(text, boolean, text[]) from public, anon, authenticated;
grant execute on function public.crs_push_claim(text, boolean, text[]) to service_role;
revoke all on function public.crs_login_link(uuid, uuid) from public, anon, authenticated;
grant execute on function public.crs_login_link(uuid, uuid) to service_role;
do $$ begin
  if exists (select 1 from public.crs_media_logins where media = 'hotpepper') then raise exception 'ホットペッパーのログインが残っています'; end if;
end $$;
alter table public.crs_media_logins drop constraint if exists crs_media_logins_media_check;
alter table public.crs_media_logins add constraint crs_media_logins_media_check check (media in ('tabelog','gnavi'));
commit;
