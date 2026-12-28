-- クーポンを、新しく作る・消す・並べ替える（2026-12-28）。流し直してもよい
--   仕事の種類 shop_coupon: changes = { op: 'new', ref: 台帳の行, set } / { op: 'del', id } / { op: 'order', ids }、expected = 頼んだときの様子
--   台帳の行の media.<媒体>.no が '' = まだその媒体に出していない。出せたら、できた番号と結ぶ。消せたら、結びを外す（どの媒体にも無くなった行は消す。記録は shp_coupon_log に残る）
begin;
-- 仕事の種類を足す
do $$ declare n text; begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.crs_push_jobs'::regclass and pg_get_constraintdef(oid) like '%shop_coupon%') then
    select conname into strict n from pg_constraint where conrelid = 'public.crs_push_jobs'::regclass and pg_get_constraintdef(oid) like '%= ANY (ARRAY[''read''%';
    execute format('alter table public.crs_push_jobs drop constraint %I', n);
    execute format('alter table public.crs_push_jobs add constraint %I check (kind in (''read'',''update'',''discover'',''sort'',''photo'',''shop_read'',''shop_update'',''shop_coupon''))', n);
    alter table public.crs_push_jobs add constraint crs_push_jobs_coupon_ck check (kind <> 'shop_coupon' or (account_id is not null and coalesce(changes->>'op', '') in ('new','del','order') and coalesce(jsonb_typeof(expected), '') = 'object'));
  end if;
end $$;
-- 受け渡し・読み直しの頼み・受け取りの3つの関数に、shop_coupon を shop_update と同じ扱いで足す（今の本番の中身のまま、その言葉だけを足す）
do $$ declare f text; d text; w text[]; begin
  foreach w slice 1 in array array[
    ['crs_push_claim', '''photo'',''shop_update'')', '''photo'',''shop_update'',''shop_coupon'')'],
    ['crs_push_claim', 'q.kind in (''shop_read'',''shop_update'')', 'q.kind in (''shop_read'',''shop_update'',''shop_coupon'')'],
    ['crs_push_finish', 'j.kind in (''shop_read'',''shop_update'')', 'j.kind in (''shop_read'',''shop_update'',''shop_coupon'')'],
    ['shp_request_read', 'r.kind in (''shop_read'',''shop_update'')', 'r.kind in (''shop_read'',''shop_update'',''shop_coupon'')']] loop
    select pg_get_functiondef(p.oid) into strict d from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = w[1];
    if position(w[3] in d) > 0 then continue; end if;
    if (length(d) - length(replace(d, w[2], ''))) <> length(w[2]) then raise exception '% の中身がいつもと違います', w[1]; end if;
    execute replace(d, w[2], w[3]);
  end loop;
end $$;

-- 仕事を1つ頼む。同じ頼みがもう動いているとき・並べ替えとほかの変更が重なるときは null
create or replace function public.shp_coupon_op(p_account uuid, p_changes jsonb, p_expected jsonb, p_user uuid) returns uuid language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare v uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  if exists (select 1 from crs_push_jobs where account_id = p_account and kind = 'shop_coupon' and status in ('queued','running')
      and (p_changes->>'op' = 'order' or changes->>'op' = 'order' or (p_changes->>'op' = 'new' and changes->>'ref' = p_changes->>'ref') or (p_changes->>'op' = 'del' and changes->>'id' = p_changes->>'id'))) then return null; end if;
  insert into crs_push_jobs (account_id, kind, changes, expected, created_by) values (p_account, 'shop_coupon', p_changes, p_expected, p_user) returning id into v;
  return v;
end $function$;

-- 終わったとき、台帳を合わせる
create or replace function public.shp_coupon_opdone() returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare a public.crs_media_accounts; r public.shp_coupons; s public.shp_scheduled; f jsonb; x jsonb; n jsonb; cc jsonb; ee jsonb; v_id text;
begin
  select * into a from crs_media_accounts where id = new.account_id;
  if new.changes->>'op' = 'new' and coalesce(new.result->>'id', '') <> '' then
    v_id := new.result->>'id';
    if exists (select 1 from shp_coupons where brand_id = a.brand_id and media->a.media->>'no' = v_id) then return new; end if;
    select * into r from shp_coupons where id = (new.changes->>'ref')::uuid and brand_id = a.brand_id and coalesce(media->a.media->>'no', '') = '' for update;
    if not found then return new; end if; -- 出している間に、台帳の行が消された。媒体にある物として、一覧の下に出る
    select v->'f' into f from shp_current c, jsonb_array_elements(c.fields->'coupons') v where c.brand_id = a.brand_id and c.media = a.media and v->>'id' = v_id limit 1;
    x := coalesce(r.media->a.media, '{}'::jsonb) || jsonb_build_object('no', v_id, 'base', coalesce(f, new.changes->'set'));
    if f->>'renew' in ('する', '自動更新', '表示しない') then x := x || jsonb_build_object('vals', coalesce(x->'vals', '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('until', f->'until', 'start', f->'start'))); end if;
    n := r.media || jsonb_build_object(a.media, x);
    update shp_coupons set media = n, version = version + 1, updated_at = now() where id = r.id;
    insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, a.brand_id, new.created_by, jsonb_build_object('u', r.u, 'media', r.media), jsonb_build_object('u', r.u, 'media', n));
  elsif new.changes->>'op' = 'del' and not exists (select 1 from shp_current c, jsonb_array_elements(c.fields->'coupons') v where c.brand_id = a.brand_id and c.media = a.media and v->>'id' = new.changes->>'id') then
    for r in select * from shp_coupons where brand_id = a.brand_id and media->a.media->>'no' = new.changes->>'id' for update loop
      n := r.media - a.media;
      insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, a.brand_id, new.created_by, jsonb_build_object('u', r.u, 'media', r.media), jsonb_build_object('u', r.u, 'media', n));
      if n = '{}'::jsonb then delete from shp_coupons where id = r.id; else update shp_coupons set media = n, version = version + 1, updated_at = now() where id = r.id; end if;
    end loop;
    -- 消したクーポンだけの「日付が来たら変わる」予定を外す（残すと、その日の、ほかの直しまで止まる）
    for s in select * from shp_scheduled where account_id = a.id and queued_at is null and changes ? 'coupons' for update loop
      select coalesce(jsonb_agg(v), '[]'::jsonb) into n from jsonb_array_elements(s.changes->'coupons') v where v->>'id' <> new.changes->>'id';
      if n = s.changes->'coupons' then continue; end if;
      cc := s.changes || jsonb_build_object('coupons', n);
      ee := s.expected || jsonb_build_object('coupons', (select jsonb_agg((select coalesce(jsonb_agg(v), '[]'::jsonb) from jsonb_array_elements(z) v where v->>'id' <> new.changes->>'id')) from jsonb_array_elements(s.expected->'coupons') z));
      if n = '[]'::jsonb then cc := cc - 'coupons'; ee := ee - 'coupons'; end if;
      if cc = '{}'::jsonb then delete from shp_scheduled where id = s.id; else update shp_scheduled set changes = cc, expected = ee where id = s.id; end if;
    end loop;
  end if;
  return new;
end $function$;
drop trigger if exists shp_coupon_opdone on public.crs_push_jobs;
create trigger shp_coupon_opdone after update of status on public.crs_push_jobs for each row when (new.kind = 'shop_coupon' and new.status = 'done' and old.status is distinct from 'done') execute function public.shp_coupon_opdone();

-- 保存（28b と同じ。まだ出していない媒体の番号 '' は、ほかの行と同じ番号と見ない）
create or replace function public.shp_coupon_save(p_brand uuid, p_id uuid, p_version integer, p_u jsonb, p_media jsonb, p_user uuid) returns jsonb language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare o public.shp_coupons; r public.shp_coupons; m text; n jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('shp_coupons:' || p_brand, 0));
  if p_id is not null then
    select * into o from shp_coupons where id = p_id and brand_id = p_brand for update;
    if not found or o.version <> p_version then return null; end if;
  end if;
  for m in select jsonb_object_keys(p_media) loop
    for r in select * from shp_coupons where brand_id = p_brand and id is distinct from p_id and media->m->>'no' = p_media->m->>'no' and coalesce(p_media->m->>'no', '') <> '' for update loop
      n := r.media - m;
      insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, p_brand, p_user, jsonb_build_object('u', r.u, 'media', r.media), jsonb_build_object('u', r.u, 'media', n));
      if n = '{}'::jsonb then delete from shp_coupons where id = r.id; else update shp_coupons set media = n, version = version + 1, updated_at = now(), updated_by = p_user where id = r.id; end if;
    end loop;
  end loop;
  if p_id is null then
    insert into shp_coupons (brand_id, u, media, updated_by, sort_order) values (p_brand, p_u, p_media, p_user, (select coalesce(max(sort_order), 0) + 1 from shp_coupons where brand_id = p_brand)) returning * into r;
  else
    update shp_coupons set u = p_u, media = p_media, version = version + 1, updated_at = now(), updated_by = p_user where id = p_id returning * into r;
  end if;
  insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, p_brand, p_user, case when p_id is null then null else jsonb_build_object('u', o.u, 'media', o.media) end, jsonb_build_object('u', r.u, 'media', r.media));
  return jsonb_build_object('id', r.id, 'version', r.version);
end $function$;

-- まだどの媒体にも出していない行を消す（出している途中なら消さない）
create or replace function public.shp_coupon_forget(p_brand uuid, p_id uuid, p_user uuid) returns boolean language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare r public.shp_coupons;
begin
  perform pg_advisory_xact_lock(hashtextextended('shp_coupons:' || p_brand, 0));
  select * into r from shp_coupons where id = p_id and brand_id = p_brand for update;
  if not found or exists (select 1 from jsonb_each(r.media) m where coalesce(m.value->>'no', '') <> '')
    or exists (select 1 from crs_push_jobs where kind = 'shop_coupon' and status in ('queued','running') and changes->>'ref' = p_id::text) then return false; end if;
  insert into shp_coupon_log (coupon_id, brand_id, by_user, before, after) values (r.id, p_brand, p_user, jsonb_build_object('u', r.u, 'media', r.media), null);
  delete from shp_coupons where id = p_id;
  return true;
end $function$;
-- 台帳の順番。今ある行の全部の番号を渡す（足りない・多いときは false）
create or replace function public.shp_coupon_sort(p_brand uuid, p_ids uuid[]) returns boolean language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended('shp_coupons:' || p_brand, 0));
  if (select coalesce(array_agg(id order by id), '{}') from shp_coupons where brand_id = p_brand) is distinct from (select coalesce(array_agg(x order by x), '{}') from unnest(p_ids) x) then return false; end if;
  update shp_coupons c set sort_order = o.n from unnest(p_ids) with ordinality o(id, n) where c.id = o.id;
  return true;
end $function$;
revoke all on function public.shp_coupon_op(uuid, jsonb, jsonb, uuid), public.shp_coupon_opdone(), public.shp_coupon_save(uuid, uuid, integer, jsonb, jsonb, uuid), public.shp_coupon_forget(uuid, uuid, uuid), public.shp_coupon_sort(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.shp_coupon_op(uuid, jsonb, jsonb, uuid), public.shp_coupon_save(uuid, uuid, integer, jsonb, jsonb, uuid), public.shp_coupon_forget(uuid, uuid, uuid), public.shp_coupon_sort(uuid, uuid[]) to service_role;
commit;
