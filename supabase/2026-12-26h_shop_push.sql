-- 2026-12-26 店舗情報を媒体に入れる仕事（社長「自分たちで直せる内容は、コースのように保存したら自動で直るように」）
--   shop_read = 媒体の店舗情報を読む／shop_update = 決めた項目だけ直す。コースと同じ列（crs_push_jobs）・同じログインを使う
--   お店のパソコンが古い間は、どちらの仕事も渡らない（受け取れる印 shop が要る）
alter table public.crs_push_jobs drop constraint crs_push_jobs_kind_check;
alter table public.crs_push_jobs add constraint crs_push_jobs_kind_check check (kind in ('read','update','discover','sort','photo','shop_read','shop_update'));
alter table public.crs_push_jobs add constraint crs_push_jobs_shop_ck check (kind <> 'shop_update' or (account_id is not null and jsonb_typeof(changes) = 'object' and jsonb_typeof(expected) = 'object') is true);
create unique index if not exists crs_push_jobs_one_shop_ix on public.crs_push_jobs (account_id, kind) where kind in ('shop_read','shop_update') and status = 'queued';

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
   where kind in ('update','sort','photo','shop_update') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';
  update crs_push_jobs set
      status = case when attempts < 3 then 'queued' else 'failed' end,
      error_kind = case when attempts < 3 then null else 'timeout' end,
      error = case when attempts < 3 then null else '読み取りが途中で止まりました' end,
      finished_at = case when attempts < 3 then null else now() end
   where kind in ('read','discover','shop_read') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';

  loop
    select q.id into v_id from crs_push_jobs q
      left join crs_media_accounts x on x.id = q.account_id
      left join crs_media_logins y on y.id = case when q.kind = 'discover' then q.login_id else x.login_id end
     where q.status = 'queued'
       -- 同じログインの仕事を、同時に2つ実行しない
       and not exists (select 1 from crs_push_jobs r where r.status = 'running' and r.login_id is not distinct from y.id)
       and case
       -- 店舗情報: 受け取れる印（shop）を出した相手にだけ渡す。直す仕事は、その媒体の印（shop:tabelog など）があるときだけ
       when q.kind in ('shop_read','shop_update') then
         'shop' = any(coalesce(p_write_media, '{}')) and not ('hotpepper_window' = any(p_write_media))
         and (x.media <> 'hotpepper' or ('hotpepper:' || x.ext_id) = any(p_write_media))
         and (q.kind = 'shop_read' or ('shop:' || x.media) = any(p_write_media))
       when p_write_media is null then
         q.kind in ('read','update') and x.media = 'tabelog' and coalesce(y.source, 'env') = 'env' and (q.kind = 'read' or coalesce(p_write, false))
       else
         case when coalesce(x.media, y.media) = 'hotpepper' then
           -- ホットペッパー: ログインは、人が押す窓（hotpepper_window）だけが取る。読み書きは、人のログインが生きているお店の分だけ
           case when q.kind = 'discover' then 'hotpepper_window' = any(p_write_media)
                else ('hotpepper:' || x.ext_id) = any(p_write_media) and (q.kind = 'read' or 'hotpepper' = any(p_write_media)) end
         else not ('hotpepper_window' = any(p_write_media)) and ( -- update・sort・photo は、その媒体に書いてよいときだけ
           q.kind in ('read','discover')
           or (x.media = 'tabelog' and coalesce(p_write, false))
           or (x.media in ('gnavi', 'retty') and x.media = any(p_write_media)))
         end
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

CREATE OR REPLACE FUNCTION public.crs_push_finish(p_job uuid, p_ok boolean, p_result jsonb DEFAULT NULL::jsonb, p_error text DEFAULT NULL::text, p_error_kind text DEFAULT NULL::text, p_items jsonb DEFAULT NULL::jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare j public.crs_push_jobs; v_brand uuid;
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
  elsif j.kind in ('shop_read','shop_update') then
    -- 店舗情報: 読んだ内容を、看板×媒体の「今出ている内容」に入れる（読んだ項目だけ。失敗でも、読めた分は新しくする）
    if jsonb_typeof(p_result->'fields') = 'object' then
      select brand_id into v_brand from crs_media_accounts where id = j.account_id;
      if v_brand is not null then
        insert into shp_current as s (brand_id, media, fields, read_at)
        select v_brand, a.media, p_result->'fields', now() from crs_media_accounts a where a.id = j.account_id
        on conflict (brand_id, media) do update set fields = s.fields || excluded.fields, read_at = excluded.read_at;
      end if;
      p_result := p_result - 'fields';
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
end $function$;

-- 直す仕事を入れる。まだ始まっていない前の仕事は、新しい内容に置きかえる
--   p_items = [{account_id, changes, expected}]。expected は、項目ごとに「媒体がこの内容なら直してよい」の並び
create or replace function public.shp_push(p_items jsonb, p_user uuid) returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
declare x jsonb; n integer := 0; v_run jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  for x in select * from jsonb_array_elements(p_items) loop
    update crs_push_jobs set status = 'cancelled', finished_at = now(), error = '新しい内容に置きかえました'
     where account_id = (x->>'account_id')::uuid and kind = 'shop_update' and status = 'queued';
    -- 今ちょうど入れている内容も、「直してよい内容」に足す（続けて保存したとき、自分の直しを、ほかの人の直しと間違えない）
    select changes into v_run from crs_push_jobs where account_id = (x->>'account_id')::uuid and kind = 'shop_update' and status = 'running' limit 1;
    insert into crs_push_jobs (account_id, kind, changes, expected, created_by)
    values ((x->>'account_id')::uuid, 'shop_update', x->'changes',
      (select jsonb_object_agg(e.key, case when v_run ? e.key then e.value || jsonb_build_array(v_run->e.key) else e.value end) from jsonb_each(x->'expected') e), p_user);
    n := n + 1;
  end loop;
  return n;
end $$;
create or replace function public.shp_request_read(p_accounts uuid[], p_user uuid) returns integer
language sql security definer set search_path to 'public', 'pg_temp' as $$
  with i as (insert into crs_push_jobs (account_id, kind, created_by) select a.id, 'shop_read', p_user from crs_media_accounts a join crs_media_logins l on l.id = a.login_id
    where a.is_active and l.is_active and l.status is distinct from 'failed' and a.brand_id is not null and a.media in ('tabelog','gnavi','retty') and (p_accounts is null or a.id = any(p_accounts))
      and not exists (select 1 from crs_push_jobs r where r.account_id = a.id and r.kind in ('shop_read','shop_update') and r.status in ('queued','running'))
    on conflict do nothing returning 1) select count(*)::integer from i
$$;
revoke all on function public.shp_push(jsonb, uuid), public.shp_request_read(uuid[], uuid) from public, anon, authenticated;
grant execute on function public.shp_push(jsonb, uuid), public.shp_request_read(uuid[], uuid) to service_role;
