-- コース管理の第9段: 媒体のログイン画面をお店×媒体の表にする。Retty・ヒトサラも登録できる（2026-12-24）
-- 2026-12-24m_login_from_info.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24n_login_board_rollback.sql
-- これを流した後に 24m を流し直さない（流し直したら、この SQL ももう一度流す）。
begin;

-- 媒体の見分けに Retty・ヒトサラを足す（この関数が、媒体の見分けの唯一の場所）
create or replace function public.crs_info_media(p_service text, p_url text) returns text
language sql immutable set search_path = public, pg_temp
as $$
  select case
    when coalesce(p_url,'') ~* 'tabelog\.com' or p_service like '%食べログ%' then 'tabelog'
    when coalesce(p_url,'') ~* 'gnavi\.co\.jp' or p_service like '%ぐるなび%' then 'gnavi'
    when coalesce(p_url,'') ~* 'hotpepper\.jp' or p_service like '%ホットペッパー%' then 'hotpepper'
    when coalesce(p_url,'') ~* 'retty\.me' or p_service ~* 'retty' then 'retty'
    when coalesce(p_url,'') ~* 'hitosara\.com' or p_service like '%ヒトサラ%' then 'hitosara' end
$$;
revoke all on function public.crs_info_media(text, text) from public, anon, authenticated;

-- 「この看板は、この媒体を使っていない」の印（未登録の数に入れない）
create table if not exists public.crs_media_unused (
  store_id uuid not null references public.stores(id) on delete cascade,
  brand_id uuid references public.shukyaku_brands(id) on delete cascade,
  media text not null check (media in ('tabelog','gnavi','hotpepper','retty','hitosara')),
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);
create unique index if not exists crs_media_unused_ix on public.crs_media_unused(store_id, media, coalesce(brand_id, '00000000-0000-0000-0000-000000000000'::uuid));
alter table public.crs_media_unused enable row level security;
revoke all on public.crs_media_unused from public, anon, authenticated;
grant select, insert, update, delete on public.crs_media_unused to service_role;
insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
values ('crs_media_unused', 'corp', 'none', 'excluded', 'コース管理。service_role だけが読み書き。見える店の判定は Edge Function course-api')
on conflict (table_name) do nothing;

-- サービス名に看板を付ける（1つのお店に看板が2つ以上あるときの見分け）。もう入っていれば、そのまま
create or replace function public.crs_info_name(p_name text, p_brand text) returns text
language sql immutable set search_path = public, pg_temp
as $$ select case when coalesce(p_brand,'') = '' or position(p_brand in p_name) > 0 then p_name else p_name || '（' || p_brand || '）' end $$;
revoke all on function public.crs_info_name(text, text) from public, anon, authenticated;

-- 社内情報管理に、媒体の ID・パスワードを足す・直す。直すときは、空の方は変えない
-- p_brand = 看板の名前（お店に看板が2つ以上あるときだけ渡す）
create or replace function public.crs_info_put(p_cred uuid, p_store uuid, p_brand text, p_media text, p_login text, p_password text, p_user uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  k info.credentials;
  v_login text := btrim(coalesce(p_login, '')); v_pass text := coalesce(p_password, '');
  s info.stores; v_id uuid; v_name text; v_url text;
begin
  if p_user is null then raise exception '人が分かりません'; end if;
  perform crs_info_as(p_user);
  if not info.has_edit_perm('id_pw') then raise exception '社内情報管理の ID・パスワードを直す権限がありません'; end if;
  if p_cred is not null then
    select * into k from info.credentials where id = p_cred for update;
    if not found or not info.can_access_corp(k.corporation_id) or k.category <> '広告媒体' or crs_info_media(k.service_name, k.login_url) is null then raise exception 'この登録は使えません'; end if;
    if v_login = '' and v_pass = '' then raise exception 'ID とパスワードが要ります'; end if;
    if v_login <> '' then update info.credentials set username = v_login, updated_at = now() where id = k.id; end if;
    if v_pass <> '' then -- 前の値は、社内情報管理のしくみ（on_secret_update）が履歴に残す
      insert into info.credential_secrets (credential_id, secret) values (k.id, v_pass) on conflict (credential_id) do update set secret = excluded.secret;
      update info.credentials set updated_at = now() where id = k.id;
    end if;
    insert into info.audit_logs (user_id, action, target, detail) values (p_user, 'update_credential_from_course', k.service_name,
      jsonb_build_object('credential_id', k.id, 'username', v_login <> '', 'secret', v_pass <> ''));
    return k.id;
  end if;
  if v_login = '' or v_pass = '' then raise exception 'ID とパスワードが要ります'; end if;
  select x.* into s from info.stores x where x.hub_store_id = p_store limit 1;
  if not found or not info.can_access_corp(s.corporation_id) then raise exception 'このお店は、社内情報管理にありません'; end if;
  select t.n, t.u into v_name, v_url from (values
    ('tabelog', '食べログ', 'https://owner.tabelog.com/owner_account/login'), ('gnavi', 'ぐるなび', 'https://manage.gnavi.co.jp/'),
    ('hotpepper', 'ホットペッパー', 'https://www.cms.hotpepper.jp/CLN/login/'), ('retty', 'Retty', 'https://owner.retty.me/'), ('hitosara', 'ヒトサラ', 'https://owner.hitosara.com/')) t(m, n, u) where t.m = p_media;
  if v_name is null then raise exception 'この媒体は登録できません'; end if;
  if exists (select 1 from info.credentials z where z.corporation_id = s.corporation_id and z.category = '広告媒体' and z.status is distinct from '解約済'
              and crs_info_media(z.service_name, z.login_url) = p_media and btrim(z.username) = v_login) then
    raise exception 'この ID は、もう社内情報管理にあります';
  end if;
  insert into info.credentials (corporation_id, category, service_name, login_url, username, status)
  values (s.corporation_id, '広告媒体', crs_info_name(v_name, p_brand), v_url, v_login, '使用中') returning id into v_id;
  insert into info.credential_secrets (credential_id, secret) values (v_id, v_pass);
  insert into info.credential_stores (credential_id, store_id) values (v_id, s.id);
  insert into info.audit_logs (user_id, action, target, detail) values (p_user, 'create_credential_from_course', v_name, jsonb_build_object('credential_id', v_id));
  return v_id;
end $$;
revoke all on function public.crs_info_put(uuid, uuid, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.crs_info_put(uuid, uuid, text, text, text, text, uuid) to service_role;

-- お店が決まっていない登録に、お店（と看板）を決める。もう決まっている物は変えない
create or replace function public.crs_info_tie(p_cred uuid, p_store uuid, p_brand text, p_user uuid) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare k info.credentials; s info.stores;
begin
  if p_user is null then raise exception '人が分かりません'; end if;
  perform crs_info_as(p_user);
  if not info.has_edit_perm('id_pw') then raise exception '社内情報管理の ID・パスワードを直す権限がありません'; end if;
  select * into k from info.credentials where id = p_cred for update;
  if not found or not info.can_access_corp(k.corporation_id) or k.category <> '広告媒体' or crs_info_media(k.service_name, k.login_url) is null then raise exception 'この登録は使えません'; end if;
  if exists (select 1 from info.credential_stores where credential_id = k.id) then raise exception 'この登録は、もうお店が決まっています'; end if;
  select x.* into s from info.stores x where x.hub_store_id = p_store and x.corporation_id = k.corporation_id limit 1;
  if not found then raise exception 'このお店は、この登録の法人にありません'; end if;
  insert into info.credential_stores (credential_id, store_id) values (k.id, s.id);
  update info.credentials set service_name = crs_info_name(service_name, p_brand), updated_at = now() where id = k.id;
  insert into info.audit_logs (user_id, action, target, detail) values (p_user, 'tie_credential_from_course', k.service_name, jsonb_build_object('credential_id', k.id, 'store', s.name));
end $$;
revoke all on function public.crs_info_tie(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.crs_info_tie(uuid, uuid, text, uuid) to service_role;

commit;
