-- コース管理の第1段（コースの台帳・料理・飲み放題・媒体ごとの反映の記録）（2026-12-24）
-- 2026-12-24c_review_area.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24f_courses_rollback.sql
-- 読み書きは Edge Function course-api（service_role）だけ（RLS有効・ポリシーなし）。
-- 新しい表と関数を足すだけで、既存の表・関数は変えない。監査は既存の gbp_audit に action を crs_ で始めて入れる。
begin;

create table if not exists public.crs_drink_plans (
  id uuid primary key default gen_random_uuid(),
  corporation_id uuid not null references public.corporations(id),
  name text not null,
  minutes int not null check (minutes between 1 and 600),
  last_order_minutes int,
  body text not null default '',        -- 飲み放題の中身
  sort_order int not null default 0,
  is_active boolean not null default true,
  updated_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.crs_courses (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id),
  brand_id uuid references public.shukyaku_brands(id) on delete set null,
  name text not null,                   -- 例: 梅コース
  headline text not null default '',    -- 目玉
  prefix text not null default '',      -- 季節の言葉
  price_in int,                         -- 税込
  list_price_in int,                    -- 割引前
  description text not null default '',
  dishes_note text not null default '', -- 料理のあとに足す文
  top_note text not null default '',    -- 料理の前に足す文
  drink_plan_id uuid references public.crs_drink_plans(id),
  stay_minutes int,
  min_people int,
  max_people int,
  caution text not null default '',
  question text not null default '',
  net_reservation boolean not null default true,
  photo_url text,
  status text not null default 'draft' check (status in ('draft','active','ended')),
  starts_on date,
  ends_on date,
  match_word text not null default '',  -- 予約のコース名と合わせる言葉
  sort_order int not null default 0,
  version int not null default 1,
  updated_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists crs_courses_store_ix on public.crs_courses(store_id, sort_order);

create table if not exists public.crs_dishes (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.crs_courses(id) on delete cascade,
  seq int not null,
  name text not null,
  note text not null default '',
  offset_minutes int,                   -- 開始から何分後に出すか（未定は null）
  station text,                         -- 焼き場など
  unique (course_id, seq) deferrable initially immediate
);

create table if not exists public.crs_media_listings (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.crs_courses(id) on delete cascade,
  media text not null check (media in ('tabelog','hotpepper','gnavi')),
  media_course_id text,
  overrides jsonb not null default '{}',
  published_snapshot jsonb,
  published_at timestamptz,
  published_by uuid references public.users(id),
  unique (course_id, media)
);

do $$
declare t text;
begin
  foreach t in array array['crs_drink_plans','crs_courses','crs_dishes','crs_media_listings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', 'none', 'excluded', 'コース管理。service_role だけが読み書き。見える法人・店の判定は Edge Function course-api'
  from (values ('crs_drink_plans'), ('crs_courses'), ('crs_dishes'), ('crs_media_listings')) v(t)
on conflict (table_name) do nothing;

-- コース本体と料理を1つの取引で保存する。version が違えば 'conflict' を返し、何も変えない
create or replace function public.crs_course_save(p jsonb, p_user uuid) returns text
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r public.crs_courses := jsonb_populate_record(null::public.crs_courses, p - 'dishes');
  v_id uuid;
begin
  if r.id is null then
    insert into crs_courses (store_id, brand_id, name, headline, prefix, price_in, list_price_in, description, dishes_note, top_note,
      drink_plan_id, stay_minutes, min_people, max_people, caution, question, net_reservation, photo_url, status, starts_on, ends_on,
      match_word, sort_order, updated_by)
    values (r.store_id, r.brand_id, r.name, r.headline, r.prefix, r.price_in, r.list_price_in, r.description, r.dishes_note, r.top_note,
      r.drink_plan_id, r.stay_minutes, r.min_people, r.max_people, r.caution, r.question, r.net_reservation, r.photo_url, r.status, r.starts_on, r.ends_on,
      r.match_word, r.sort_order, p_user)
    returning id into v_id;
  else
    update crs_courses set brand_id = r.brand_id, name = r.name, headline = r.headline, prefix = r.prefix, price_in = r.price_in,
      list_price_in = r.list_price_in, description = r.description, dishes_note = r.dishes_note, top_note = r.top_note,
      drink_plan_id = r.drink_plan_id, stay_minutes = r.stay_minutes, min_people = r.min_people, max_people = r.max_people,
      caution = r.caution, question = r.question, net_reservation = r.net_reservation, photo_url = r.photo_url, status = r.status,
      starts_on = r.starts_on, ends_on = r.ends_on, match_word = r.match_word, sort_order = r.sort_order,
      version = version + 1, updated_by = p_user, updated_at = now()
    where id = r.id and version = r.version
    returning id into v_id;
    if v_id is null then return 'conflict'; end if;
    delete from crs_dishes where course_id = v_id;
  end if;
  insert into crs_dishes (course_id, seq, name, note, offset_minutes, station)
  select v_id, t.ord, t.d->>'name', coalesce(t.d->>'note', ''), (t.d->>'offset_minutes')::int, t.d->>'station'
    from jsonb_array_elements(coalesce(p->'dishes', '[]'::jsonb)) with ordinality as t(d, ord);
  return v_id::text;
end $$;
revoke all on function public.crs_course_save(jsonb, uuid) from public, anon, authenticated;
grant execute on function public.crs_course_save(jsonb, uuid) to service_role;

commit;
