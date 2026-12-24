-- コース管理の第8段: 媒体の ID・パスワードの正本を、社内情報管理（info.credentials）の1か所にする（2026-12-24）
-- 2026-12-24l_course_photo_push.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24m_login_from_info_rollback.sql
-- これを流した後に 2026-12-24i を流し直さない（流し直したら、この SQL ももう一度流す）。
-- コース管理は「どの登録を使うか」だけを持つ。ID・パスワードは写さず、仕事のときにその場で社内情報管理から読む。
-- 見る・直す権限は、社内情報管理の決まり（info.has_perm / has_edit_perm / can_access_corp）をそのまま使う。
begin;

alter table public.crs_media_logins drop constraint if exists crs_media_logins_source_check;
alter table public.crs_media_logins add constraint crs_media_logins_source_check check (source in ('vault','env','info'));
-- 社内情報管理で消されたら、ここは空になる（消す操作の邪魔をしない）
alter table public.crs_media_logins add column if not exists info_credential_id uuid references info.credentials(id) on delete set null;
create unique index if not exists crs_media_logins_info_ix on public.crs_media_logins(info_credential_id) where info_credential_id is not null and is_active;

-- 社内情報管理の1件が、どの媒体か
create or replace function public.crs_info_media(p_service text, p_url text) returns text
language sql immutable set search_path = public, pg_temp
as $$
  select case
    when coalesce(p_url,'') ~* 'tabelog\.com' or p_service like '%食べログ%' then 'tabelog'
    when coalesce(p_url,'') ~* 'gnavi\.co\.jp' or p_service like '%ぐるなび%' then 'gnavi'
    when coalesce(p_url,'') ~* 'hotpepper\.jp' or p_service like '%ホットペッパー%' then 'hotpepper' end
$$;
revoke all on function public.crs_info_media(text, text) from public, anon, authenticated;

-- 操作している人になりかわって、社内情報管理の権限の関数を使えるようにする（この呼び出しの中だけ）
create or replace function public.crs_info_as(p_user uuid) returns void
language sql set search_path = public, pg_temp
as $$ select set_config('request.jwt.claim.sub', p_user::text, true) $$;
revoke all on function public.crs_info_as(uuid) from public, anon, authenticated;

-- 社内情報管理にある媒体の登録の一覧。ID は先頭2文字だけ。パスワードは出さない
create or replace function public.crs_info_list(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v jsonb;
begin
  if p_user is null then raise exception '人が分かりません'; end if;
  perform crs_info_as(p_user);
  if not info.has_perm('id_pw') then return jsonb_build_object('canView', false, 'canEdit', false, 'items', '[]'::jsonb); end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', k.id, 'media', m.media, 'service', k.service_name, 'corporationId', c.id, 'status', k.status,
      'idHint', case when btrim(coalesce(k.username,'')) = '' then '' else left(btrim(k.username), 2) || '…' end,
      'ready', btrim(coalesce(k.username,'')) <> '' and coalesce(x.secret,'') <> '',
      'storeIds', coalesce((select jsonb_agg(s.hub_store_id order by s.name) from info.credential_stores cs join info.stores s on s.id = cs.store_id
                             where cs.credential_id = k.id and s.hub_store_id is not null), '[]'::jsonb),
      'storeNames', coalesce((select string_agg(s.name, '・' order by s.name) from info.credential_stores cs join info.stores s on s.id = cs.store_id where cs.credential_id = k.id), '')
    ) order by m.media, k.service_name, k.created_at), '[]'::jsonb) into v
    from info.credentials k
    cross join lateral (select public.crs_info_media(k.service_name, k.login_url) media) m
    join public.corporations c on c.legacy_info_id = k.corporation_id
    left join info.credential_secrets x on x.credential_id = k.id
   where k.category = '広告媒体' and m.media is not null and k.status is distinct from '解約済' and info.can_access_corp(k.corporation_id);
  return jsonb_build_object('canView', true, 'canEdit', info.has_edit_perm('id_pw'), 'items', v);
end $$;
revoke all on function public.crs_info_list(uuid) from public, anon, authenticated;
grant execute on function public.crs_info_list(uuid) to service_role;

-- 社内情報管理の1件を、コース管理で使う。もう使っていれば、その番号を返す
create or replace function public.crs_login_link(p_cred uuid, p_user uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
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
end $$;
revoke all on function public.crs_login_link(uuid, uuid) from public, anon, authenticated;
grant execute on function public.crs_login_link(uuid, uuid) to service_role;

-- コース管理の画面から足す・直す。ID とパスワードは社内情報管理に入れる（コース管理には残さない）
-- p_stores = 足すときに結ぶお店（ポータルの店の番号）
drop function if exists public.crs_login_put(uuid, uuid, text, text, text, text, text, uuid[], uuid);
create or replace function public.crs_login_put(p_id uuid, p_corp uuid, p_media text, p_label text, p_login_type text,
  p_login text, p_password text, p_stores uuid[], p_user uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r public.crs_media_logins;
  v_login text := btrim(coalesce(p_login, ''));
  v_pass text := coalesce(p_password, '');
  v_media text; v_corp uuid; v_info_corp uuid; v_cred uuid; v_type text; v_id uuid; v_name text;
begin
  if p_user is null then raise exception '人が分かりません'; end if;
  perform crs_info_as(p_user);
  if p_id is not null then
    select * into r from crs_media_logins where id = p_id for update;
    if not found then raise exception 'このログインはありません'; end if;
  end if;
  v_media := coalesce(r.media, p_media); v_corp := coalesce(r.corporation_id, p_corp); v_cred := r.info_credential_id;
  if v_media not in ('tabelog','gnavi') then raise exception 'この媒体は準備中です'; end if;
  v_type := case when v_media = 'gnavi' then coalesce(p_login_type, r.login_type, 'merchant') else 'merchant' end;

  if v_login <> '' or v_pass <> '' then
    if r.source = 'env' then raise exception 'このログインのパスワードは、ここでは変えられません'; end if;
    select legacy_info_id into v_info_corp from corporations where id = v_corp;
    if v_info_corp is null then raise exception '社内情報管理に、この法人がありません'; end if;
    if not info.has_edit_perm('id_pw') or not info.can_access_corp(v_info_corp) then raise exception '社内情報管理の ID・パスワードを直す権限がありません'; end if;
    if v_cred is null then
      if v_login = '' or v_pass = '' then raise exception 'ID とパスワードが要ります'; end if;
      if exists (select 1 from info.credentials k where k.corporation_id = v_info_corp and k.status is distinct from '解約済'
                  and crs_info_media(k.service_name, k.login_url) = v_media and btrim(k.username) = v_login) then
        raise exception 'この ID は、もう社内情報管理にあります';
      end if;
      v_name := case v_media when 'tabelog' then '食べログ' else 'ぐるなび' end;
      insert into info.credentials (corporation_id, category, service_name, login_url, username, status)
      values (v_info_corp, '広告媒体', v_name, case v_media when 'tabelog' then 'https://owner.tabelog.com/owner_account/login' else 'https://manage.gnavi.co.jp/' end, v_login, '使用中')
      returning id into v_cred;
      insert into info.credential_secrets (credential_id, secret) values (v_cred, v_pass);
      insert into info.credential_stores (credential_id, store_id)
      select v_cred, s.id from info.stores s where s.hub_store_id = any(coalesce(p_stores, '{}')) and s.corporation_id = v_info_corp;
      insert into info.audit_logs (user_id, action, target, detail) values (p_user, 'create_credential_from_course', v_name, jsonb_build_object('credential_id', v_cred));
    else
      select service_name into v_name from info.credentials where id = v_cred;
      if v_login <> '' then update info.credentials set username = v_login, updated_at = now() where id = v_cred; end if;
      if v_pass <> '' then -- 前の値は、社内情報管理のしくみ（on_secret_update）が履歴に残す
        insert into info.credential_secrets (credential_id, secret) values (v_cred, v_pass)
        on conflict (credential_id) do update set secret = excluded.secret;
        update info.credentials set updated_at = now() where id = v_cred;
      end if;
      insert into info.audit_logs (user_id, action, target, detail) values (p_user, 'update_credential_from_course', v_name,
        jsonb_build_object('credential_id', v_cred, 'username', v_login <> '', 'secret', v_pass <> ''));
    end if;
  elsif p_id is null then
    raise exception 'ID とパスワードが要ります';
  end if;

  if p_id is null then
    insert into crs_media_logins (corporation_id, media, label, login_type, source, info_credential_id, id_hint, created_by)
    values (v_corp, v_media, coalesce(p_label, ''), v_type, 'info', v_cred, left(v_login, 2) || '…', p_user)
    returning id into v_id;
    return v_id;
  end if;
  update crs_media_logins set label = coalesce(p_label, ''), login_type = v_type,
      info_credential_id = v_cred,
      source = case when v_cred is not null then 'info' else source end,
      secret_id = case when v_cred is not null then null else secret_id end,
      id_hint = case when v_login <> '' then left(v_login, 2) || '…' else id_hint end,
      status = case when v_login <> '' or v_pass <> '' or v_type <> r.login_type then 'new' else status end,
      last_error_kind = case when v_login <> '' or v_pass <> '' or v_type <> r.login_type then null else last_error_kind end,
      updated_at = now()
   where id = r.id;
  if v_cred is not null and r.secret_id is not null then delete from vault.secrets where id = r.secret_id; end if;
  return r.id;
end $$;
revoke all on function public.crs_login_put(uuid, uuid, text, text, text, text, text, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.crs_login_put(uuid, uuid, text, text, text, text, text, uuid[], uuid) to service_role;

-- 実行中の仕事にだけ、ログインを渡す。社内情報管理の物は、その場で読む（お店のパソコンには前と同じ形で渡す）
create or replace function public.crs_login_secret(p_job uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  j public.crs_push_jobs;
  r public.crs_media_logins;
  v text; v_login text;
begin
  select * into j from crs_push_jobs where id = p_job;
  if not found or j.status <> 'running' then raise exception 'この仕事は実行中ではありません'; end if;
  select * into r from crs_media_logins where id = j.login_id and is_active;
  if not found then raise exception 'ログインがありません'; end if;
  if r.source = 'env' then return jsonb_build_object('source', 'env', 'login_type', r.login_type); end if;
  if r.source = 'info' then
    select btrim(k.username), x.secret into v_login, v from info.credentials k join info.credential_secrets x on x.credential_id = k.id
     where k.id = r.info_credential_id and k.status is distinct from '解約済';
    if coalesce(v_login, '') = '' or coalesce(v, '') = '' then raise exception 'ログインがありません'; end if;
    return jsonb_build_object('source', 'vault', 'login_type', r.login_type, 'login', v_login, 'password', v);
  end if;
  select decrypted_secret into v from vault.decrypted_secrets where id = r.secret_id;
  if v is null then raise exception 'ログインがありません'; end if;
  return jsonb_build_object('source', 'vault', 'login_type', r.login_type, 'login', v::jsonb->>'login', 'password', v::jsonb->>'password');
end $$;
revoke all on function public.crs_login_secret(uuid) from public, anon, authenticated;
grant execute on function public.crs_login_secret(uuid) to service_role;

-- 社内情報管理で ID かパスワードが変わったら、「違います」の印を外して、次から新しい物で試せるようにする
create or replace function public.crs_info_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if tg_table_name = 'credentials' then
    if new.username is distinct from old.username then
      update crs_media_logins set status = 'new', last_error_kind = null, id_hint = left(btrim(coalesce(new.username,'')), 2) || '…', updated_at = now() where info_credential_id = new.id;
    end if;
  elsif tg_op = 'INSERT' or new.secret is distinct from old.secret then
    update crs_media_logins set status = 'new', last_error_kind = null, updated_at = now() where info_credential_id = new.credential_id;
  end if;
  return null;
end $$;
revoke all on function public.crs_info_changed() from public, anon, authenticated;
drop trigger if exists crs_info_changed on info.credentials;
create trigger crs_info_changed after update of username on info.credentials for each row execute function public.crs_info_changed();
drop trigger if exists crs_info_changed on info.credential_secrets;
create trigger crs_info_changed after insert or update of secret on info.credential_secrets for each row execute function public.crs_info_changed();

-- コース管理だけに入れてあった物で、社内情報管理に ID もパスワードも同じ物が1件だけあれば、そちらを使う形に変えて、写しを消す
do $$
declare r record; v jsonb; v_cred uuid; v_n int;
begin
  for r in select l.*, c.legacy_info_id from public.crs_media_logins l join public.corporations c on c.id = l.corporation_id where l.source = 'vault' and l.is_active loop
    select decrypted_secret::jsonb into v from vault.decrypted_secrets where id = r.secret_id;
    select count(*), (array_agg(k.id))[1] into v_n, v_cred
      from info.credentials k join info.credential_secrets x on x.credential_id = k.id
     where k.corporation_id = r.legacy_info_id and k.status is distinct from '解約済' and public.crs_info_media(k.service_name, k.login_url) = r.media
       and btrim(k.username) = btrim(v->>'login') and x.secret = v->>'password'
       and not exists (select 1 from public.crs_media_logins z where z.info_credential_id = k.id);
    if v_n = 1 then
      update public.crs_media_logins set source = 'info', info_credential_id = v_cred, secret_id = null, updated_at = now() where id = r.id;
      delete from vault.secrets where id = r.secret_id;
    end if;
  end loop;
end $$;

commit;
