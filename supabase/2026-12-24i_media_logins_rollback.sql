-- 2026-12-24i_media_logins.sql の戻し（登録した ID・パスワード、見えたお店の一覧は消える。媒体に出した内容は変わらない）
-- 先に、course-api と画面を前の版に戻してから流す。お店のパソコンは新旧どちらでも動く。
-- 画面でつないだ看板の行は残る。
begin;
do $$
begin
  if to_regclass('public.crs_media_logins') is not null then
    delete from vault.secrets where id in (select secret_id from public.crs_media_logins where secret_id is not null);
  end if;
end $$;
drop function if exists public.crs_login_save(uuid, uuid, text, text, text, text, text, uuid);
drop function if exists public.crs_login_delete(uuid);
drop function if exists public.crs_login_secret(uuid);
drop function if exists public.crs_push_claim(text, boolean, text[]);
delete from public.crs_push_jobs where kind = 'discover';
drop index if exists public.crs_push_jobs_discover_one_ix;
alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_target_ck;
alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_kind_check;
alter table public.crs_push_jobs add constraint crs_push_jobs_kind_check check (kind in ('read','update'));
alter table public.crs_push_jobs alter column account_id set not null;
alter table public.crs_push_jobs drop column if exists login_id;
alter table public.crs_media_accounts drop column if exists login_id;
drop table if exists public.crs_media_found;
drop table if exists public.crs_media_logins;
delete from public.tenant_scope_registry where table_name in ('crs_media_logins', 'crs_media_found');

-- 前の版の関数に戻す（2026-12-24h と同じ）
-- 仕事を1件取る。p_write=false のときは read だけ。
-- 20分以上便りが無い read は取り直す（3回まで）。update は取り直さない（二重に入れない）
create or replace function public.crs_push_claim(p_worker text, p_write boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  j public.crs_push_jobs;
  v_ext text;
begin
  update crs_push_jobs set status = 'failed', error_kind = 'unknown', error = '食べログの画面で、入ったかどうかを確かめてください', finished_at = now()
   where kind = 'update' and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';
  update crs_push_jobs set
      status = case when attempts < 3 then 'queued' else 'failed' end,
      error_kind = case when attempts < 3 then null else 'timeout' end,
      error = case when attempts < 3 then null else '読み取りが途中で止まりました' end,
      finished_at = case when attempts < 3 then null else now() end
   where kind = 'read' and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';

  select q.* into j from crs_push_jobs q
   where q.status = 'queued' and (q.kind = 'read' or coalesce(p_write, false))
   order by q.created_at for update skip locked limit 1;
  if j.id is null then return jsonb_build_object('job', null); end if;
  select ext_id into v_ext from crs_media_accounts where id = j.account_id and is_active and media = 'tabelog';
  if v_ext is null then
    update crs_push_jobs set status = 'failed', error_kind = 'other', error = 'このアカウントは使っていません', finished_at = now() where id = j.id;
    return jsonb_build_object('job', null);
  end if;
  update crs_push_jobs set status = 'running', attempts = attempts + 1, started_at = now(), heartbeat_at = now(),
      result = jsonb_build_object('worker', left(coalesce(p_worker, ''), 100))
   where id = j.id returning * into j;
  return jsonb_build_object('job', to_jsonb(j) || jsonb_build_object('ext_id', v_ext));
end $$;
revoke all on function public.crs_push_claim(text, boolean) from public, anon, authenticated;
grant execute on function public.crs_push_claim(text, boolean) to service_role;

-- 終わり。p_items = [{media_course_id, fields, listed}]
-- read の成功: そのアカウントの今の値を、まとめて入れ替える。update: 渡された分だけ置き換える
create or replace function public.crs_push_finish(p_job uuid, p_ok boolean, p_result jsonb default null, p_error text default null,
  p_error_kind text default null, p_items jsonb default null) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare j public.crs_push_jobs;
begin
  select * into j from crs_push_jobs where id = p_job for update;
  if not found or j.status <> 'running' then return false; end if;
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
  update crs_push_jobs set status = case when p_ok then 'done' else 'failed' end, result = coalesce(p_result, result),
      error = case when p_ok then null else left(p_error, 500) end, error_kind = case when p_ok then null else p_error_kind end,
      finished_at = now()
   where id = j.id;
  return true;
end $$;
revoke all on function public.crs_push_finish(uuid, boolean, jsonb, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.crs_push_finish(uuid, boolean, jsonb, text, text, jsonb) to service_role;

commit;
