-- コース管理の第4段: 媒体の ID・パスワードを画面で登録して、どのお店でもつなげる（2026-12-24）
-- 2026-12-24h_course_push.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24i_media_logins_rollback.sql
-- ID・パスワードは vault にだけ入れる（表には入れない）。読み書きは Edge Function course-api と、お店のパソコン（どちらも service_role）だけ。
-- これを流した後に 2026-12-24h を流し直さない（仕事を取る関数が2つ並ぶため。流し直したら、この SQL ももう一度流す）。
begin;

-- 媒体のログイン
create table if not exists public.crs_media_logins (
  id uuid primary key default gen_random_uuid(),
  corporation_id uuid not null references public.corporations(id),
  media text not null check (media in ('tabelog','gnavi')),
  label text not null default '',
  login_type text not null default 'merchant' check (login_type in ('merchant','group')),
  source text not null default 'vault' check (source in ('vault','env')),
  secret_id uuid,                        -- vault.secrets の id
  id_hint text not null default '',      -- ID の先頭2文字と「…」だけ
  status text not null default 'new' check (status in ('new','ok','failed')),
  last_error_kind text,
  checked_at timestamptz,
  is_active boolean not null default true,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- そのログインで見えたお店
create table if not exists public.crs_media_found (
  login_id uuid not null references public.crs_media_logins(id) on delete cascade,
  ext_id text not null,
  name text not null default '',
  seen_at timestamptz not null default now(),
  unique (login_id, ext_id)
);

alter table public.crs_media_accounts add column if not exists login_id uuid references public.crs_media_logins(id);
alter table public.crs_push_jobs add column if not exists login_id uuid references public.crs_media_logins(id);

-- discover（ログインを確かめて、お店を一覧にする）はアカウントが無い
alter table public.crs_push_jobs alter column account_id drop not null;
alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_kind_check;
alter table public.crs_push_jobs add constraint crs_push_jobs_kind_check check (kind in ('read','update','discover'));
alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_target_ck;
alter table public.crs_push_jobs add constraint crs_push_jobs_target_ck check (
  (kind = 'discover' and account_id is null and login_id is not null) or (kind <> 'discover' and account_id is not null));
create unique index if not exists crs_push_jobs_discover_one_ix on public.crs_push_jobs(login_id) where kind = 'discover' and status in ('queued','running');

do $$
declare t text;
begin
  foreach t in array array['crs_media_logins','crs_media_found'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', 'none', 'excluded', 'コース管理。service_role だけが読み書き。見える法人・店の判定は Edge Function course-api'
  from (values ('crs_media_logins'), ('crs_media_found')) v(t)
on conflict (table_name) do nothing;

-- 今の食べログの ID（お店のパソコンの設定にある物）を1行にする。法人は、今のアカウントが一番多い法人
insert into public.crs_media_logins (corporation_id, media, label, source, status)
select s.corporation_id, 'tabelog', '今の食べログ', 'env', 'ok'
  from public.crs_media_accounts a join public.stores s on s.id = a.store_id
 where a.media = 'tabelog' and s.corporation_id is not null
   and not exists (select 1 from public.crs_media_logins l where l.media = 'tabelog' and l.source = 'env')
 group by s.corporation_id order by count(*) desc, s.corporation_id limit 1;

update public.crs_media_accounts a set login_id = l.id
  from public.crs_media_logins l
 where l.media = 'tabelog' and l.source = 'env' and a.media = 'tabelog' and a.login_id is null and a.is_active;

-- 保存。パスワードが空なら、ID もパスワードも変えない（覚え書きだけ直す）
create or replace function public.crs_login_save(p_id uuid, p_corp uuid, p_media text, p_label text, p_login_type text,
  p_login text, p_password text, p_user uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r public.crs_media_logins;
  v_id uuid := coalesce(p_id, gen_random_uuid());
  v_type text := case when p_media = 'gnavi' then coalesce(p_login_type, 'merchant') else 'merchant' end;
  v_new boolean := coalesce(p_password, '') <> '';
begin
  if v_new and coalesce(p_login, '') = '' then raise exception 'ID が要ります'; end if;
  if p_id is null then
    if not v_new then raise exception 'ID とパスワードが要ります'; end if;
    insert into crs_media_logins (id, corporation_id, media, label, login_type, source, secret_id, id_hint, created_by)
    values (v_id, p_corp, p_media, coalesce(p_label, ''), v_type, 'vault',
      vault.create_secret(json_build_object('login', p_login, 'password', p_password)::text, 'crs_login_' || v_id, 'コース管理の媒体ログイン'),
      left(p_login, 2) || '…', p_user);
    return v_id;
  end if;
  select * into r from crs_media_logins where id = p_id for update;
  if not found then raise exception 'このログインはありません'; end if;
  if r.source = 'env' then
    if v_new then raise exception 'このログインのパスワードは、ここでは変えられません'; end if;
    update crs_media_logins set label = coalesce(p_label, ''), updated_at = now() where id = r.id;
    return r.id;
  end if;
  v_type := case when r.media = 'gnavi' then coalesce(p_login_type, r.login_type) else 'merchant' end;
  if v_new then perform vault.update_secret(r.secret_id, json_build_object('login', p_login, 'password', p_password)::text); end if;
  update crs_media_logins set label = coalesce(p_label, ''), login_type = v_type,
      id_hint = case when v_new then left(p_login, 2) || '…' else id_hint end,
      status = case when v_new or v_type <> r.login_type then 'new' else status end,
      last_error_kind = case when v_new or v_type <> r.login_type then null else last_error_kind end,
      updated_at = now()
   where id = r.id;
  return r.id;
end $$;
revoke all on function public.crs_login_save(uuid, uuid, text, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.crs_login_save(uuid, uuid, text, text, text, text, text, uuid) to service_role;

-- 消す。'ok' / 'used'（つないだ看板がある）/ 'env'（消せない）/ 'busy'（確かめている途中）
create or replace function public.crs_login_delete(p_id uuid) returns text
language plpgsql security definer set search_path = public, pg_temp
as $$
declare r public.crs_media_logins;
begin
  select * into r from crs_media_logins where id = p_id for update;
  if not found then return 'ok'; end if;
  if r.source = 'env' then return 'env'; end if;
  if exists (select 1 from crs_media_accounts where login_id = p_id and is_active) then return 'used'; end if;
  if exists (select 1 from crs_push_jobs where login_id = p_id and status = 'running') then return 'busy'; end if;
  delete from crs_push_jobs where login_id = p_id and kind = 'discover';
  update crs_push_jobs set login_id = null where login_id = p_id;
  update crs_media_accounts set login_id = null where login_id = p_id;
  delete from crs_media_logins where id = p_id;
  delete from vault.secrets where id = r.secret_id;
  return 'ok';
end $$;
revoke all on function public.crs_login_delete(uuid) from public, anon, authenticated;
grant execute on function public.crs_login_delete(uuid) to service_role;

-- 実行中の仕事にだけ、ログインを渡す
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
revoke all on function public.crs_login_secret(uuid) from public, anon, authenticated;
grant execute on function public.crs_login_secret(uuid) to service_role;

-- 仕事を1件取る。p_write = 食べログに書いてよいか。p_write_media = 書いてよい媒体（新しいお店のパソコンは必ず渡す。空でもよい）
-- p_write_media が無い呼び出し（前の版のお店のパソコン）には、今の食べログの ID の read / update だけを渡す
drop function if exists public.crs_push_claim(text, boolean);
create or replace function public.crs_push_claim(p_worker text, p_write boolean, p_write_media text[] default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  j public.crs_push_jobs;
  a public.crs_media_accounts;
  l public.crs_media_logins;
  v_id uuid;
begin
  update crs_push_jobs set status = 'failed', error_kind = 'unknown', error = '媒体の画面で、入ったかどうかを確かめてください', finished_at = now()
   where kind = 'update' and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';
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
     where q.status = 'queued' and case
       when p_write_media is null then
         q.kind in ('read','update') and x.media = 'tabelog' and coalesce(y.source, 'env') = 'env' and (q.kind = 'read' or coalesce(p_write, false))
       else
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
end $$;
revoke all on function public.crs_push_claim(text, boolean, text[]) from public, anon, authenticated;
grant execute on function public.crs_push_claim(text, boolean, text[]) to service_role;

-- 終わり。read / update の p_items = [{media_course_id, fields, listed}]、discover の p_items = [{ext_id, name}]
create or replace function public.crs_push_finish(p_job uuid, p_ok boolean, p_result jsonb default null, p_error text default null,
  p_error_kind text default null, p_items jsonb default null) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare j public.crs_push_jobs;
begin
  select * into j from crs_push_jobs where id = p_job for update;
  if not found or j.status <> 'running' then return false; end if;
  if j.kind = 'discover' then
    if p_ok then
      if jsonb_typeof(p_items) is distinct from 'array' then raise exception 'items が要ります'; end if;
      delete from crs_media_found where login_id = j.login_id;
      insert into crs_media_found (login_id, ext_id, name)
      select distinct on (x->>'ext_id') j.login_id, x->>'ext_id', left(coalesce(x->>'name', ''), 100)
        from jsonb_array_elements(p_items) x where coalesce(x->>'ext_id', '') <> '';
    end if;
  else
    if j.kind = 'read' and p_ok then
      if jsonb_typeof(p_items) is distinct from 'array' then raise exception 'items が要ります'; end if;
      delete from crs_media_current where account_id = j.account_id;
    end if;
    if jsonb_typeof(p_items) = 'array' and (p_ok or j.kind = 'update') then
      insert into crs_media_current (account_id, media_course_id, fields, listed, read_at)
      select distinct on (x->>'media_course_id') j.account_id, x->>'media_course_id', x->'fields', coalesce((x->>'listed')::boolean, true), now()
        from jsonb_array_elements(p_items) x
       where coalesce(x->>'media_course_id', '') <> '' and jsonb_typeof(x->'fields') = 'object'
      on conflict (account_id, media_course_id) do update set fields = excluded.fields, listed = excluded.listed, read_at = excluded.read_at;
    end if;
  end if;
  -- 違う ID・パスワードで何度も試さないように、ログインできなかったら止める
  if j.login_id is not null then
    if p_ok then
      update crs_media_logins set status = 'ok', last_error_kind = null, checked_at = now() where id = j.login_id;
    elsif p_error_kind = 'auth_expired' then
      update crs_media_logins set status = 'failed', last_error_kind = p_error_kind, checked_at = now() where id = j.login_id;
    else
      update crs_media_logins set last_error_kind = p_error_kind where id = j.login_id;
    end if;
  end if;
  update crs_push_jobs set status = case when p_ok then 'done' else 'failed' end, result = coalesce(p_result, result),
      error = case when p_ok then null else left(p_error, 500) end, error_kind = case when p_ok then null else p_error_kind end,
      finished_at = now()
   where id = j.id;
  return true;
end $$;
revoke all on function public.crs_push_finish(uuid, boolean, jsonb, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.crs_push_finish(uuid, boolean, jsonb, text, text, jsonb) to service_role;

commit;
