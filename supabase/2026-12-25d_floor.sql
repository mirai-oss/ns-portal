-- 現場の画面（店の iPad）第1段（2026-12-25）: 席ごとのコースの提供
-- 予約の元の行（rsv_reservations）は書き換えない。取り込みのたびに行の id が付け替わるので、目印 rsv_ref（取り込み元・口座・予約の自然キーのハッシュ）で結び付ける。
-- 読み書きは Edge Function floor-api（service_role）だけ。何度流しても同じ結果。戻し: 2026-12-25d_floor_rollback.sql
begin;

create table if not exists public.flr_devices (          -- 店の端末（iPad）。鍵とつなぐ数字は、ハッシュだけを持つ
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id),
  label text not null check (char_length(label) between 1 and 40),
  token_hash text unique,
  pair_hash text unique,
  pair_expires_at timestamptz,
  paired_at timestamptz,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);
create index if not exists flr_devices_store_ix on public.flr_devices(store_id) where revoked_at is null;

create table if not exists public.flr_pair_fails (at timestamptz not null default now()); -- つなぐ数字の間違い（続けて試すのを止める）
create index if not exists flr_pair_fails_ix on public.flr_pair_fails(at);

create table if not exists public.flr_course_names (     -- 予約に書かれたコース名 → 台帳のコース（現場で選んだ答え。course_id が無ければ「コースなし」）
  store_id uuid not null references public.stores(id),
  name_key text not null,
  course_id uuid references public.crs_courses(id) on delete cascade,
  updated_at timestamptz not null default now(),
  primary key (store_id, name_key)
);

create table if not exists public.flr_visits (
  id uuid primary key,
  store_id uuid not null references public.stores(id),
  visit_date date not null,                              -- 営業日（朝5時で切り替わる）
  rsv_ref text,
  table_no text not null default '' check (char_length(table_no) <= 60),
  party int check (party between 1 and 500),
  label text not null default '' check (char_length(label) <= 60),
  course_id uuid references public.crs_courses(id) on delete set null,
  course_name text not null default '',
  stay_minutes int,
  started_at timestamptz not null,
  ended_at timestamptz,
  created_by_user uuid references public.users(id),
  created_by_device uuid references public.flr_devices(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (store_id, visit_date, rsv_ref)
);
create index if not exists flr_visits_open_ix on public.flr_visits(store_id) where ended_at is null;

create table if not exists public.flr_items (            -- 始めたときのコースの写し。あとで台帳を直しても、提供中の席は変わらない
  visit_id uuid not null references public.flr_visits(id) on delete cascade,
  seq int not null,
  name text not null,
  note text not null default '',
  served_at timestamptz,
  served_by_user uuid references public.users(id),
  served_by_device uuid references public.flr_devices(id),
  primary key (visit_id, seq)
);

do $$
declare t text;
begin
  foreach t in array array['flr_devices','flr_pair_fails','flr_course_names','flr_visits','flr_items'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', 'none', 'excluded', '現場の画面。service_role だけが読み書き。見える店の判定は Edge Function floor-api'
  from (values ('flr_devices'), ('flr_pair_fails'), ('flr_course_names'), ('flr_visits'), ('flr_items')) v(t)
on conflict (table_name) do nothing;

-- コースの料理を写す（まだ1品も出していないときだけ呼ぶ）
create or replace function public.flr_copy_dishes(p_visit uuid, p_course uuid) returns void
language sql security definer set search_path = public, pg_temp
as $$
  delete from flr_items where visit_id = p_visit;
  insert into flr_items (visit_id, seq, name, note)
  select p_visit, row_number() over (order by d.seq), d.name, d.note from crs_dishes d where d.course_id = p_course;
$$;

-- 席を始める。同じ番号・同じ予約で何度呼んでも1つだけ。返すのは席の番号
create or replace function public.flr_start(p_id uuid, p_store uuid, p_date date, p_ref text, p_table text, p_party int, p_label text,
  p_course uuid, p_at timestamptz, p_user uuid, p_device uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_id uuid; c public.crs_courses;
begin
  if p_course is not null then
    select * into c from crs_courses where id = p_course and store_id = p_store;
    if not found then raise exception 'flr: course'; end if;
  end if;
  insert into flr_visits (id, store_id, visit_date, rsv_ref, table_no, party, label, course_id, course_name, stay_minutes, started_at, created_by_user, created_by_device)
  values (p_id, p_store, p_date, p_ref, p_table, p_party, p_label, p_course, coalesce(c.name, ''), c.stay_minutes, p_at, p_user, p_device)
  on conflict do nothing returning id into v_id;
  if v_id is null then
    select id into v_id from flr_visits where store_id = p_store and (id = p_id or (p_ref is not null and visit_date = p_date and rsv_ref = p_ref))
     order by (id = p_id) desc limit 1;
    if v_id is null then raise exception 'flr: id'; end if; -- ほかの店の番号
    return v_id;
  end if;
  if p_course is not null then perform flr_copy_dishes(v_id, p_course); end if;
  return v_id;
end $$;

-- コースを選び直す。1品でも出していたら false
create or replace function public.flr_set_course(p_visit uuid, p_store uuid, p_course uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare c public.crs_courses;
begin
  perform 1 from flr_visits where id = p_visit and store_id = p_store for update;
  if not found then raise exception 'flr: visit'; end if;
  if exists (select 1 from flr_items where visit_id = p_visit and served_at is not null) then return false; end if;
  if p_course is not null then
    select * into c from crs_courses where id = p_course and store_id = p_store;
    if not found then raise exception 'flr: course'; end if;
  end if;
  update flr_visits set course_id = p_course, course_name = coalesce(c.name, ''), stay_minutes = c.stay_minutes, updated_at = now() where id = p_visit;
  perform flr_copy_dishes(p_visit, p_course);
  return true;
end $$;

-- 間違えて始めた席を取り消す。1品でも出していたら false
create or replace function public.flr_remove(p_visit uuid, p_store uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  perform 1 from flr_visits where id = p_visit and store_id = p_store for update;
  if not found then return true; end if;
  if exists (select 1 from flr_items where visit_id = p_visit and served_at is not null) then return false; end if;
  delete from flr_visits where id = p_visit;
  return true;
end $$;

-- つなぐ数字を使って端末をつなぐ。数字は1回だけ。間違いが10分に20回を超えたら、しばらく全部断る
create or replace function public.flr_pair(p_pair_hash text, p_token_hash text) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('flr_pair'));
  delete from flr_pair_fails where at < now() - interval '1 day';
  if (select count(*) from flr_pair_fails where at > now() - interval '10 minutes') >= 20 then raise exception 'flr: too_many'; end if;
  update flr_devices set token_hash = p_token_hash, pair_hash = null, pair_expires_at = null, paired_at = now(), last_seen_at = now()
   where pair_hash = p_pair_hash and pair_expires_at > now() and revoked_at is null returning id into v_id;
  if v_id is null then insert into flr_pair_fails default values; end if;
  return v_id;
end $$;

do $$
declare f text;
begin
  foreach f in array array['flr_copy_dishes(uuid,uuid)','flr_start(uuid,uuid,date,text,text,int,text,uuid,timestamptz,uuid,uuid)',
    'flr_set_course(uuid,uuid,uuid)','flr_remove(uuid,uuid)','flr_pair(text,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
commit;
