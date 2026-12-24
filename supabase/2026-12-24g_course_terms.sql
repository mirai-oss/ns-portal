-- コース管理の第2段: 時期ごとの内容・媒体の出し分け・媒体だけの言葉・入れた記録（2026-12-24）
-- 2026-12-24f_courses.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24g_course_terms_rollback.sql
-- 1つのコース（family_id が同じ行）が、時期ごとの内容を1行ずつ持つ。
-- apply_from/apply_to（この内容を使う期間）は、starts_on/ends_on（媒体の欄に入れる掲載期間）とは別物。
begin;

alter table public.crs_courses add column if not exists family_id uuid;
alter table public.crs_courses add column if not exists apply_from date;  -- null = はじめから
alter table public.crs_courses add column if not exists apply_to date;    -- null = ずっと
update public.crs_courses set family_id = id where family_id is null;
alter table public.crs_courses alter column family_id set not null;
alter table public.crs_courses drop constraint if exists crs_courses_apply_ck;
alter table public.crs_courses add constraint crs_courses_apply_ck check (apply_from is null or apply_to is null or apply_from <= apply_to);
create index if not exists crs_courses_family_ix on public.crs_courses(family_id);

-- family_id の指定が無い新しい行は、自分の id
create or replace function public.crs_course_family() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  new.family_id := coalesce(new.family_id, new.id);
  return new;
end $$;
revoke all on function public.crs_course_family() from public, anon, authenticated;
grant execute on function public.crs_course_family() to service_role;
drop trigger if exists crs_courses_family_tg on public.crs_courses;
create trigger crs_courses_family_tg before insert on public.crs_courses for each row execute function public.crs_course_family();

alter table public.crs_media_listings add column if not exists enabled boolean not null default true;      -- この媒体に出すか
alter table public.crs_media_listings add column if not exists title_prefix text not null default '';     -- コース名の頭に付ける言葉
alter table public.crs_media_listings add column if not exists extra_text text not null default '';       -- 内容の最初に足す文
alter table public.crs_media_listings add column if not exists removed_at timestamptz;                    -- 取り下げた日時

-- 媒体に入れた・取り下げた記録（足すだけ）
create table if not exists public.crs_publish_log (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.crs_courses(id) on delete cascade,
  media text not null check (media in ('tabelog','hotpepper','gnavi')),
  kind text not null check (kind in ('published','removed')),
  snapshot jsonb,
  at timestamptz not null default now(),
  by_user uuid references public.users(id)
);
create index if not exists crs_publish_log_course_ix on public.crs_publish_log(course_id, at desc);
alter table public.crs_publish_log enable row level security;
revoke all on public.crs_publish_log from public, anon, authenticated;
grant select, insert, update, delete on public.crs_publish_log to service_role;
insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
values ('crs_publish_log', 'corp', 'none', 'excluded', 'コース管理。service_role だけが読み書き。見える法人・店の判定は Edge Function course-api')
on conflict (table_name) do nothing;

-- コース本体と料理を1つの取引で保存する。
-- version が違えば 'conflict'、同じコースの掲載中の内容と期間が重なれば 'overlap' を返し、何も変えない
create or replace function public.crs_course_save(p jsonb, p_user uuid) returns text
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r public.crs_courses := jsonb_populate_record(null::public.crs_courses, p - 'dishes');
  k public.crs_courses;
  v_id uuid;
  v_family uuid := r.family_id;
  v_from date := r.apply_from;
  v_to date := r.apply_to;
begin
  if r.id is not null then
    select family_id into v_family from crs_courses where id = r.id;
  end if;
  if v_family is not null then
    perform pg_advisory_xact_lock(hashtextextended('crs:' || v_family::text, 0));
  end if;
  if r.id is not null then
    select * into k from crs_courses where id = r.id for update;
    if not found or k.version is distinct from r.version then return 'conflict'; end if;
    -- 期間の指定が無い呼び出しでは、今の期間を消さない
    if not p ? 'apply_from' then v_from := k.apply_from; end if;
    if not p ? 'apply_to' then v_to := k.apply_to; end if;
  end if;
  if r.status = 'active' and v_family is not null and exists (
    select 1 from crs_courses o where o.family_id = v_family and o.id is distinct from r.id and o.status = 'active'
      and daterange(o.apply_from, o.apply_to, '[]') && daterange(v_from, v_to, '[]')) then
    return 'overlap';
  end if;
  if r.id is null then
    insert into crs_courses (store_id, brand_id, name, headline, prefix, price_in, list_price_in, description, dishes_note, top_note,
      drink_plan_id, stay_minutes, min_people, max_people, caution, question, net_reservation, photo_url, status, starts_on, ends_on,
      match_word, sort_order, updated_by, family_id, apply_from, apply_to)
    values (r.store_id, r.brand_id, r.name, r.headline, r.prefix, r.price_in, r.list_price_in, r.description, r.dishes_note, r.top_note,
      r.drink_plan_id, r.stay_minutes, r.min_people, r.max_people, r.caution, r.question, r.net_reservation, r.photo_url, r.status, r.starts_on, r.ends_on,
      r.match_word, r.sort_order, p_user, r.family_id, v_from, v_to)
    returning id into v_id;
  else
    update crs_courses set brand_id = r.brand_id, name = r.name, headline = r.headline, prefix = r.prefix, price_in = r.price_in,
      list_price_in = r.list_price_in, description = r.description, dishes_note = r.dishes_note, top_note = r.top_note,
      drink_plan_id = r.drink_plan_id, stay_minutes = r.stay_minutes, min_people = r.min_people, max_people = r.max_people,
      caution = r.caution, question = r.question, net_reservation = r.net_reservation, photo_url = r.photo_url, status = r.status,
      starts_on = r.starts_on, ends_on = r.ends_on, match_word = r.match_word, sort_order = r.sort_order,
      apply_from = v_from, apply_to = v_to, version = version + 1, updated_by = p_user, updated_at = now()
    where id = r.id
    returning id into v_id;
    delete from crs_dishes where course_id = v_id;
  end if;
  insert into crs_dishes (course_id, seq, name, note, offset_minutes, station)
  select v_id, t.ord, t.d->>'name', coalesce(t.d->>'note', ''), (t.d->>'offset_minutes')::int, t.d->>'station'
    from jsonb_array_elements(coalesce(p->'dishes', '[]'::jsonb)) with ordinality as t(d, ord);
  return v_id::text;
end $$;
revoke all on function public.crs_course_save(jsonb, uuid) from public, anon, authenticated;
grant execute on function public.crs_course_save(jsonb, uuid) to service_role;

-- 次の時期の内容をまとめて作る。p = {start, items:[{course_id, version, mode:"next"|"rest", price_in, prefix}]}
-- 返り値: {"ids":[新しい行]} / {"error":"conflict"|"overlap"}（エラーのときは全部取り消し）
create or replace function public.crs_terms_add(p jsonb, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_start date := (p->>'start')::date;
  v_today date := (now() at time zone 'Asia/Tokyo')::date;
  v_family uuid;
  v_families uuid[] := '{}';
  v_ids uuid[] := '{}';
  it jsonb;
  k public.crs_courses;  -- 元
  c public.crs_courses;  -- 過去の内容をもう一度出すとき、その日に使っている内容
  n public.crs_courses;  -- 新しい行
begin
  if v_start is null then return jsonb_build_object('error', 'overlap'); end if;
  for v_family in
    select distinct o.family_id from jsonb_array_elements(p->'items') x join crs_courses o on o.id = (x->>'course_id')::uuid order by 1
  loop
    perform pg_advisory_xact_lock(hashtextextended('crs:' || v_family::text, 0));
  end loop;
  begin
    for it in select value from jsonb_array_elements(p->'items') loop
      select * into k from crs_courses where id = (it->>'course_id')::uuid for update;
      if not found or k.version is distinct from (it->>'version')::int then raise exception 'conflict' using errcode = 'CR001'; end if;
      v_families := v_families || k.family_id;
      n := k;
      if k.status = 'ended' or coalesce(k.apply_to < v_today, false) then
        -- もう一度出す: 元は変えない。その日に使っている内容があれば、前の日までにする
        if it->>'mode' <> 'next' then raise exception 'overlap' using errcode = 'CR002'; end if;
        select * into c from crs_courses where family_id = k.family_id and id <> k.id and status = 'active'
          and daterange(apply_from, apply_to, '[]') @> v_start order by apply_from desc nulls last limit 1 for update;
        if found then
          if c.apply_from >= v_start then raise exception 'overlap' using errcode = 'CR002'; end if;
          n.apply_to := c.apply_to;
          update crs_courses set apply_to = v_start - 1, version = version + 1, updated_by = p_user, updated_at = now() where id = c.id;
        else
          select min(apply_from) - 1 into n.apply_to from crs_courses where family_id = k.family_id and status = 'active' and apply_from > v_start;
        end if;
        n.status := 'active';
      else
        if coalesce(v_start <= k.apply_from, false) or coalesce(v_start > k.apply_to, false) then raise exception 'overlap' using errcode = 'CR002'; end if;
        update crs_courses set apply_to = v_start - 1, version = version + 1, updated_by = p_user, updated_at = now() where id = k.id;
      end if;
      if it->>'mode' = 'next' then
        n.id := gen_random_uuid();
        n.apply_from := v_start;
        n.version := 1;
        if n.ends_on < v_start then n.ends_on := null; end if;  -- 過ぎた掲載終了日は引き継がない
        if it ? 'price_in' then n.price_in := (it->>'price_in')::int; end if;
        if it ? 'prefix' then n.prefix := coalesce(it->>'prefix', ''); end if;
        n.updated_by := p_user;
        n.created_at := now();
        n.updated_at := now();
        insert into crs_courses select n.*;
        insert into crs_dishes (course_id, seq, name, note, offset_minutes, station)
          select n.id, seq, name, note, offset_minutes, station from crs_dishes where course_id = k.id;
        insert into crs_media_listings (course_id, media, media_course_id, overrides, published_snapshot, published_at, published_by,
            enabled, title_prefix, extra_text, removed_at)
          select n.id, media, media_course_id, overrides, published_snapshot, published_at, published_by, enabled, title_prefix, extra_text, removed_at
            from crs_media_listings where course_id = k.id;
        v_ids := v_ids || n.id;
      end if;
    end loop;
    if exists (
      select 1 from crs_courses a join crs_courses b on a.family_id = b.family_id and a.id < b.id
      where a.family_id = any(v_families) and a.status = 'active' and b.status = 'active'
        and daterange(a.apply_from, a.apply_to, '[]') && daterange(b.apply_from, b.apply_to, '[]')) then
      raise exception 'overlap' using errcode = 'CR002';
    end if;
  exception
    when sqlstate 'CR001' then return jsonb_build_object('error', 'conflict');
    when sqlstate 'CR002' then return jsonb_build_object('error', 'overlap');
  end;
  return jsonb_build_object('ids', to_jsonb(v_ids));
end $$;
revoke all on function public.crs_terms_add(jsonb, uuid) from public, anon, authenticated;
grant execute on function public.crs_terms_add(jsonb, uuid) to service_role;

-- これからの内容をやめる。始まっていなくて、入れた記録が無いものだけ。直前の内容の終わりを元に戻す
create or replace function public.crs_term_cancel(p_id uuid, p_user uuid) returns text
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_family uuid;
  k public.crs_courses;
begin
  select family_id into v_family from crs_courses where id = p_id;
  if v_family is null then return 'ng'; end if;
  perform pg_advisory_xact_lock(hashtextextended('crs:' || v_family::text, 0));
  select * into k from crs_courses where id = p_id for update;
  if not found or k.apply_from is null or k.apply_from <= (now() at time zone 'Asia/Tokyo')::date
     or exists (select 1 from crs_publish_log where course_id = p_id) then
    return 'ng';
  end if;
  delete from crs_courses where id = p_id;
  update crs_courses set apply_to = k.apply_to, version = version + 1, updated_by = p_user, updated_at = now()
  where id = (select id from crs_courses where family_id = v_family and status <> 'ended' and apply_to = k.apply_from - 1
              order by apply_from desc nulls last limit 1);
  return 'ok';
end $$;
revoke all on function public.crs_term_cancel(uuid, uuid) from public, anon, authenticated;
grant execute on function public.crs_term_cancel(uuid, uuid) to service_role;

commit;
