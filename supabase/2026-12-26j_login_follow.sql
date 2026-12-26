-- 2026-12-26 社内情報管理の ID・パスワードが変わったとき／登録し直したとき／お店が増えたときに、人が何もしなくても続きから動くように
--  ・ID・パスワードを直した（前からある動き）→ 数分後に入り直して確かめる。＋ 今回: 入れずに止まっていた仕事を、自動でもう一度
--  ・新しい行で登録し直した／お店のパソコンの中の共通 ID のままだった → 入れることを確かめてから、社内情報管理の登録へ移す
--  ・登録にお店を足した → 見えるお店を読み直して、つなぐ

-- 今の入り方が古いか（共通 ID・登録が消えた／解約済・入れなかった）
create or replace function public.crs_login_stale(l public.crs_media_logins) returns boolean
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select not l.is_active or l.source = 'env' or l.status = 'failed'
    or (l.source = 'info' and not exists (select 1 from info.credentials k where k.id = l.info_credential_id and k.status is distinct from '解約済'))
$$;
-- その登録のお店に、まだつないでいない看板があるか（「載せていない」と印を付けた物は除く）
create or replace function public.crs_login_waiting(p_cred uuid, p_media text, p_info_store uuid) returns boolean
language sql stable security definer set search_path to 'public', 'pg_temp' as $$
  select exists (select 1 from info.credential_stores cs join info.stores i on i.id = cs.store_id join stores s on s.id = i.hub_store_id
      left join shukyaku_brands b on b.store_id = s.id and b.is_active is not false
     where cs.credential_id = p_cred and (p_info_store is null or cs.store_id = p_info_store)
       and s.is_active and s.location_type = 'store' and not coalesce(s.seisan_target, false)
       and not exists (select 1 from crs_media_accounts a where a.store_id = s.id and a.brand_id is not distinct from b.id and a.media = p_media and a.is_active)
       and not exists (select 1 from crs_media_unused u where u.store_id = s.id and u.media = p_media and not u.used and (u.brand_id is null or u.brand_id = b.id)))
$$;
-- 入れずに止まった仕事を、もう一度並べる。7日以内の、いちばん新しい物だけ（あとから別の内容を頼んでいたら、古い方は動かさない）
create or replace function public.crs_retry_auth(p_login uuid) returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
declare n integer;
begin
  update crs_push_jobs q set status = 'queued', error = null, error_kind = null, finished_at = null, started_at = null, heartbeat_at = null, attempts = 0, login_id = p_login
   where q.id in (
     select distinct on (j.account_id, j.kind, j.media_course_id) j.id from crs_push_jobs j join crs_media_accounts a on a.id = j.account_id
      where a.login_id = p_login and a.is_active and j.kind <> 'discover'
      order by j.account_id, j.kind, j.media_course_id, j.created_at desc)
     and q.status = 'failed' and q.error_kind = 'auth_expired' and q.finished_at > now() - interval '7 days';
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.crs_login_stale(public.crs_media_logins), public.crs_login_waiting(uuid, text, uuid), public.crs_retry_auth(uuid) from public, anon, authenticated;

-- 登録にお店を足したら、見えるお店を読み直す（ホットペッパーは人が窓で入るので触らない）
create or replace function public.crs_info_store_added() returns trigger
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
begin
  update crs_media_logins l set status = 'new', updated_at = now()
   where l.info_credential_id = new.credential_id and l.is_active and l.status = 'ok' and l.media in ('tabelog','gnavi','retty') and crs_login_waiting(new.credential_id, l.media, new.store_id);
  return null;
end $$;
revoke all on function public.crs_info_store_added() from public, anon, authenticated;
drop trigger if exists crs_info_store_added on info.credential_stores;
create trigger crs_info_store_added after insert on info.credential_stores for each row execute function public.crs_info_store_added();

CREATE OR REPLACE FUNCTION public.crs_auto_connect()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare k record; f record; v_login uuid; v_acc uuid; n_login int := 0; n_link int := 0; n_mark int := 0; n_move int := 0;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('crs_auto_connect', 0)) then return null; end if;

  -- 1) 登録 → 使う印と、ログインの確かめ
  for k in
    select c.id, m.media, co.id corp, left(btrim(c.username), 2) || '…' hint,
           coalesce((select left(string_agg(s.name, '・' order by s.name), 60) from info.credential_stores cs join info.stores s on s.id = cs.store_id where cs.credential_id = c.id), '') label
      from info.credentials c
      cross join lateral (select crs_info_media(c.service_name, c.login_url) media) m
      join corporations co on co.legacy_info_id = c.corporation_id
     where c.category = '広告媒体' and m.media in ('tabelog','gnavi','retty') and c.status is distinct from '解約済'
       and coalesce(c.updated_at, c.created_at) < now() - interval '1 minute' -- お店の結びを入れ終わるのを待つ
       and btrim(coalesce(c.username, '')) <> '' and exists (select 1 from info.credential_secrets x where x.credential_id = c.id and x.secret <> '')
       and not exists (select 1 from crs_media_logins l where l.info_credential_id = c.id)
       and not exists (select 1 from crs_auto_seen z where z.credential_id = c.id)
       -- 登録のお店の中に、まだつないでいない看板が1つでもあるときだけ
       and exists (select 1 from info.credential_stores cs join info.stores i on i.id = cs.store_id join stores s on s.id = i.hub_store_id
                    left join shukyaku_brands b on b.store_id = s.id and b.is_active is not false
                    where cs.credential_id = c.id and s.is_active and s.location_type = 'store' and not coalesce(s.seisan_target, false)
                      and not exists (select 1 from crs_media_accounts a join crs_media_logins o on o.id = a.login_id -- つながっていても、今の入り方が古い・入れないなら、新しい登録を使う
                                       where a.store_id = s.id and a.brand_id is not distinct from b.id and a.media = m.media and a.is_active and not crs_login_stale(o)))
     order by c.created_at limit 5
  loop
    insert into crs_media_logins (corporation_id, media, label, source, info_credential_id, id_hint) values (k.corp, k.media, k.label, 'info', k.id, k.hint) returning id into v_login;
    insert into crs_push_jobs (login_id, kind, status) values (v_login, 'discover', 'queued');
    insert into crs_auto_seen (credential_id) values (k.id) on conflict do nothing;
    insert into gbp_audit (action, detail) values ('crs_auto_login', jsonb_build_object('login_id', v_login, 'credential_id', k.id));
    n_login := n_login + 1;
  end loop;

  -- 1b) 社内情報管理で ID かパスワードを直した登録（印が new に戻っている）は、もう一度だけ確かめる
  insert into crs_push_jobs (login_id, kind, status)
  select l.id, 'discover', 'queued' from crs_media_logins l
   where l.is_active and l.source = 'info' and l.status = 'new' and l.media in ('tabelog','gnavi','retty') and l.updated_at < now() - interval '1 minute'
     and not exists (select 1 from crs_push_jobs j where j.login_id = l.id and j.kind = 'discover' and (j.status in ('queued','running') or j.created_at >= l.updated_at))
  on conflict do nothing;

  -- 1c) まだつないでいないお店が登録に残っているログインは、週に1度、見えるお店を読み直す（あとからグループに足されたお店を見つける）
  insert into crs_push_jobs (login_id, kind, status)
  select l.id, 'discover', 'queued' from crs_media_logins l
   where l.is_active and l.source = 'info' and l.status = 'ok' and l.media in ('tabelog','gnavi','retty') and crs_login_waiting(l.info_credential_id, l.media, null)
     and not exists (select 1 from crs_push_jobs j where j.login_id = l.id and j.kind = 'discover' and j.created_at > now() - interval '7 days')
  on conflict do nothing;

  -- 2) 見つかったお店 → つなぐ（前に人が外した番号は、触らない）
  for f in
    with shop as (
      select l.id login_id, l.media, l.info_credential_id cred, x.ext_id, x.name,
             regexp_replace(lower(normalize(x.name, NFKC)), '\s', '', 'g') n,
             (select array_agg(i.hub_store_id) from info.credential_stores cs join info.stores i on i.id = cs.store_id where cs.credential_id = l.info_credential_id and i.hub_store_id is not null) ties
        from crs_media_found x join crs_media_logins l on l.id = x.login_id
       where l.is_active and l.status = 'ok' and l.source = 'info' and l.media in ('tabelog','gnavi','retty') and x.name !~ '閉店'
         and not exists (select 1 from crs_media_accounts a where a.media = l.media and a.ext_id = x.ext_id)
    ), unit as (
      select s.id store_id, b.id brand_id, regexp_replace(lower(normalize(coalesce(b.name, s.name), NFKC)), '\s', '', 'g') brand,
             -- 場所の言葉 = お店の名前のうち、看板の名前ではない言葉（鳥一代 新橋 → 新橋）
             (select array_agg(w) from (select case when length(t) > 2 then regexp_replace(lower(t), '店$', '') else lower(t) end w from regexp_split_to_table(normalize(s.name, NFKC), '\s+') t) q
               where length(w) >= 2 and not exists (select 1 from shukyaku_brands o where o.store_id = s.id and regexp_replace(lower(normalize(o.name, NFKC)), '\s', '', 'g') = w)) places
        from stores s left join shukyaku_brands b on b.store_id = s.id and b.is_active is not false
       where s.is_active and s.location_type = 'store' and not coalesce(s.seisan_target, false)
    ), hit as (
      select shop.*, u.store_id, u.brand_id, count(*) over (partition by shop.login_id, shop.ext_id) per_shop, count(*) over (partition by shop.media, u.store_id, u.brand_id) per_unit
        from shop join unit u on position(u.brand in shop.n) > 0
         and (u.places is null or exists (select 1 from unnest(u.places) p where position(p in shop.n) > 0))
         and u.store_id = any(shop.ties) -- 登録にお店が決まっているときだけ
         and not exists (select 1 from crs_media_accounts a where a.store_id = u.store_id and a.brand_id is not distinct from u.brand_id and a.media = shop.media and a.is_active)
    )
    select * from hit where per_shop = 1 and per_unit = 1
  loop
    insert into crs_media_accounts (store_id, brand_id, media, ext_id, label, login_id) values (f.store_id, f.brand_id, f.media, f.ext_id, f.name, f.login_id) returning id into v_acc;
    insert into crs_push_jobs (account_id, kind, status) values (v_acc, 'read', 'queued');
    insert into gbp_audit (action, detail) values ('crs_auto_link', jsonb_build_object('account_id', v_acc, 'login_id', f.login_id, 'store_id', f.store_id));
    n_link := n_link + 1;
  end loop;

  -- 2b) 今の入り方が古い（お店のパソコンの中の共通の ID・登録が消えた・入れない）お店は、同じお店に入れた新しい登録へ移す
  for f in
    select distinct on (a.id) a.id acc, a.store_id, o.id was, l.id login_id from crs_media_accounts a
      join crs_media_logins o on o.id = a.login_id
      join crs_media_logins l on l.media = a.media and l.id <> o.id and l.is_active and l.status = 'ok' and l.source = 'info' and not crs_login_stale(l)
      join crs_media_found x on x.login_id = l.id and x.ext_id = a.ext_id
      join info.credential_stores cs on cs.credential_id = l.info_credential_id join info.stores i on i.id = cs.store_id and i.hub_store_id = a.store_id
     where a.is_active and a.media in ('tabelog','gnavi','retty') and crs_login_stale(o)
       and not exists (select 1 from crs_push_jobs j where j.account_id = a.id and j.status = 'running')
     order by a.id, l.checked_at desc nulls last
  loop
    update crs_media_accounts set login_id = f.login_id where id = f.acc;
    insert into gbp_audit (action, detail) values ('crs_auto_move', jsonb_build_object('account_id', f.acc, 'from', f.was, 'to', f.login_id, 'store_id', f.store_id));
    perform crs_retry_auth(f.login_id);
    n_move := n_move + 1;
  end loop;

  -- 3) 登録のあとも残っている「載せていない」を外す。登録の名前に看板があれば、その看板だけ
  delete from crs_media_unused u
   where not u.used and exists (
     select 1 from info.credentials c join info.credential_stores cs on cs.credential_id = c.id join info.stores i on i.id = cs.store_id
      where i.hub_store_id = u.store_id and c.category = '広告媒体' and c.status is distinct from '解約済' and crs_info_media(c.service_name, c.login_url) = u.media
        and coalesce(c.updated_at, c.created_at) > u.created_at and btrim(coalesce(c.username, '')) <> ''
        and (u.brand_id is null
             or exists (select 1 from shukyaku_brands b where b.id = u.brand_id and position(b.name in c.service_name) > 0)
             or not exists (select 1 from shukyaku_brands b where b.store_id = u.store_id and position(b.name in c.service_name) > 0)));
  get diagnostics n_mark = row_count;
  return jsonb_build_object('login', n_login, 'link', n_link, 'mark', n_mark, 'move', n_move);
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
      if j.kind = 'discover' then perform crs_retry_auth(j.login_id); end if; -- 入れるようになったら、止まっていた仕事をもう一度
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
