-- コース管理の第6段: 並べ替えを食べログに入れる・まとめて反映（2026-12-24）
-- 2026-12-24j_course_photos.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24k_course_sort_bulk_rollback.sql
-- これを流した後に 2026-12-24h・24i を流し直さない（古い決まりに戻るため。流し直したら、この SQL ももう一度流す）。
begin;

-- 仕事の種類に sort（並べ替え）を足す。changes = {"order":[番号…]}（入れる順）、expected = {"order":[番号…]}（画面で見ていた順）
alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_kind_check;
alter table public.crs_push_jobs add constraint crs_push_jobs_kind_check check (kind in ('read','update','discover','sort'));
alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_sort_ck;
alter table public.crs_push_jobs add constraint crs_push_jobs_sort_ck check (kind <> 'sort' or (
  account_id is not null and course_id is null
  and coalesce(jsonb_typeof(changes->'order'), '') = 'array' and coalesce(jsonb_typeof(expected->'order'), '') = 'array'));

-- 順番待ち・実行中は、read と sort はアカウントごとに種類ごとに1つ、update はアカウントのコースの番号ごとに1つ
drop index if exists public.crs_push_jobs_one_ix;
create unique index if not exists crs_push_jobs_one_kind_ix on public.crs_push_jobs(account_id, kind) where kind in ('read','sort') and status in ('queued','running');
create unique index if not exists crs_push_jobs_one_update_ix on public.crs_push_jobs(account_id, media_course_id) where kind = 'update' and status in ('queued','running');

-- 仕事を取る・終わりの関数（2026-12-24i の形に、sort と「同じログインは1つずつ」を足す。引数は同じ）
create or replace function public.crs_push_claim(p_worker text, p_write boolean, p_write_media text[] default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  j public.crs_push_jobs;
  a public.crs_media_accounts;
  l public.crs_media_logins;
  v_id uuid;
begin
  -- 同時に2台が取りに来ても、同じログインの仕事を2つ渡さないように、1台ずつ順に取る
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  update crs_push_jobs set status = 'failed', error_kind = 'unknown', error = '媒体の画面で、入ったかどうかを確かめてください', finished_at = now()
   where kind in ('update','sort') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';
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
       else -- update と sort は、その媒体に書いてよいときだけ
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
  -- 並べ替えができたら、読んである今の値の順番も同じにする（そのアカウントの行だけ。ほかの値は変えない）
  if j.kind = 'sort' and p_ok and jsonb_typeof(p_result->'order') = 'array' then
    update crs_media_current m set fields = m.fields || jsonb_build_object('__order', (o.n - 1)::text)
      from jsonb_array_elements_text(p_result->'order') with ordinality o(no, n)
     where m.account_id = j.account_id and m.media_course_id = o.no;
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
