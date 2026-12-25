-- コース管理 第12段（2026-12-25）: ぐるなび・ホットペッパーにも写真を入れる
-- 変えるのは crs_push_finish の1か所だけ: 覚える写真の番号に、英字も使えるようにする（ぐるなび 0n7n・ホットペッパー P051905959）。
-- 何度流しても同じ結果。24l は、この後に流し直さない。戻し: 2026-12-25c_course_photo_media_rollback.sql
begin;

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
    if jsonb_typeof(p_items) = 'array' and (p_ok or j.kind in ('update','photo')) then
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
  -- 写真: 媒体に上げた写真の番号を覚える（途中で失敗しても残す。次は上げ直さない）
  if j.kind = 'photo' and coalesce(p_result->>'image_id', '') ~ '^[0-9A-Za-z]{1,40}$' then
    insert into crs_media_photos (account_id, path, photo_id, image_id, url)
    values (j.account_id, j.changes->'photo'->>'path', (j.changes->'photo'->>'id')::uuid, p_result->>'image_id', p_result->>'photo')
    on conflict (account_id, path) do update set image_id = excluded.image_id, url = coalesce(excluded.url, crs_media_photos.url), updated_at = now();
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
