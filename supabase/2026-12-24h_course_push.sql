-- コース管理の第3段: 食べログの今の掲載を読む・選んだ項目を食べログに入れる（2026-12-24）
-- 2026-12-24g_course_terms.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24h_course_push_rollback.sql
-- 読み書きは Edge Function course-api と、お店のパソコンの取り込み（どちらも service_role）だけ。
-- 新しい表と関数を足すだけで、既存の表・関数は変えない。
begin;

-- 媒体のアカウント（食べログの店の番号と、お店・看板の対応）
create table if not exists public.crs_media_accounts (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id),
  brand_id uuid references public.shukyaku_brands(id) on delete set null,
  media text not null check (media in ('tabelog','hotpepper','gnavi')),
  ext_id text not null,
  label text not null default '',
  is_active boolean not null default true,
  unique (media, ext_id)
);

-- お店のパソコンに頼む仕事（read=今の掲載を読む／update=選んだ項目を入れる）
create table if not exists public.crs_push_jobs (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.crs_media_accounts(id) on delete cascade,
  kind text not null check (kind in ('read','update')),
  course_id uuid references public.crs_courses(id) on delete cascade,
  media_course_id text,
  changes jsonb,        -- {項目: 新しい値}
  expected jsonb,       -- {項目: 画面で見ていた食べログの値}
  status text not null default 'queued' check (status in ('queued','running','done','failed','cancelled')),
  result jsonb,
  error text,
  error_kind text,
  attempts int not null default 0,
  applied_at timestamptz,   -- 「入れた記録」を残した日時（二重に残さない）
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  heartbeat_at timestamptz,
  finished_at timestamptz,
  constraint crs_push_jobs_update_ck check (kind <> 'update' or (course_id is not null and media_course_id is not null and changes is not null and expected is not null))
);
-- 順番待ち・実行中は、アカウントごとに1つだけ
create unique index if not exists crs_push_jobs_one_ix on public.crs_push_jobs(account_id) where status in ('queued','running');
create index if not exists crs_push_jobs_account_ix on public.crs_push_jobs(account_id, created_at desc);

-- 食べログの今の値（read の結果）
create table if not exists public.crs_media_current (
  account_id uuid not null references public.crs_media_accounts(id) on delete cascade,
  media_course_id text not null,
  fields jsonb not null,
  listed boolean not null default true,
  read_at timestamptz not null default now(),
  unique (account_id, media_course_id)
);

do $$
declare t text;
begin
  foreach t in array array['crs_media_accounts','crs_push_jobs','crs_media_current'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', 'none', 'excluded', 'コース管理。service_role だけが読み書き。見える法人・店の判定は Edge Function course-api'
  from (values ('crs_media_accounts'), ('crs_push_jobs'), ('crs_media_current')) v(t)
on conflict (table_name) do nothing;

-- 食べログの9件。お店か看板が見つからない行は入れない
insert into public.crs_media_accounts (store_id, brand_id, media, ext_id, label)
select s.id, b.id, 'tabelog', v.ext_id, v.store || '／' || v.brand
  from (values
    ('鳥一代 本店', '鳥一代', '13041811'),
    ('芝の鳥一代', '芝の鳥一代', '13079606'),
    ('鳥一代 恵比寿', '鳥一代', '13133927'),
    ('鳥一代 新橋', '鳥一代', '13161526'),
    ('鳥一代 はなれ', '鳥一代', '13242211'),
    ('鶏武者 新横浜', '鶏武者', '14092481'),
    ('鶏武者 新横浜', '匠味', '14092616'),
    ('鶏武者 川崎店', '匠味', '14097453'),
    ('鶏武者 川崎店', '鶏武者', '14097454')
  ) v(store, brand, ext_id)
  join public.stores s on s.name = v.store
  join public.shukyaku_brands b on b.store_id = s.id and b.name = v.brand
on conflict (media, ext_id) do nothing;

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

-- 便り。false が返ったら、その仕事はもう実行中でない（続けない）
create or replace function public.crs_push_heartbeat(p_job uuid, p_message text default null) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  update crs_push_jobs set heartbeat_at = now(),
      result = case when p_message is null then result else coalesce(result, '{}'::jsonb) || jsonb_build_object('step', left(p_message, 100)) end
   where id = p_job and status = 'running';
  return found;
end $$;
revoke all on function public.crs_push_heartbeat(uuid, text) from public, anon, authenticated;
grant execute on function public.crs_push_heartbeat(uuid, text) to service_role;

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
