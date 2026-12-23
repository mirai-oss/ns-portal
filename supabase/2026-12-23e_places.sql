-- 物件（場所）ごとの履歴 第1段（2026-12-23）。設計書: docs/設計書_物件ごとの履歴_2026-12-23.md §6 の 1・2
-- 何度流しても同じ結果。戻し: 2026-12-23e_places_rollback.sql
-- 新しい表と関数を足すだけ（stores・会社・看板・権限・経営ダッシュボードの表は読むだけ）。
-- 読み書きは Edge Function place-history（service_role・マスターだけ）だけ（RLS有効・ポリシーなし）。
begin;

create table if not exists public.places (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  postal_code text,
  address text,
  building text,
  floor text,
  memo text,
  address_checked boolean not null default false,
  is_active boolean not null default true,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.place_tenants (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id),
  store_id uuid references public.stores(id),        -- null = システムに無い昔の店
  label text,                                         -- 店名。store_id が無いときは必須
  corp_label text,
  business_type text,
  valid_from date,                                    -- null = 分からない／はじめから
  valid_to date,                                      -- null = いまも
  note text,
  is_void boolean not null default false,             -- 取り消し（行は消さない）
  created_by uuid,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint place_tenants_range_ck check (valid_from is null or valid_to is null or valid_to >= valid_from),
  constraint place_tenants_name_ck check (store_id is not null or length(btrim(coalesce(label, ''))) > 0)
);
create index if not exists place_tenants_place_idx on public.place_tenants (place_id);
create index if not exists place_tenants_store_idx on public.place_tenants (store_id);

create table if not exists public.place_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  user_id uuid,
  table_name text not null,
  row_id uuid not null,
  action text not null,
  before jsonb,
  after jsonb
);

-- 同じ物件で、同じ店の期間は重ならない（別の店は同じ時期にあってよい）
create or replace function public.place_tenants_guard() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if new.store_id is not null and not new.is_void then
    perform pg_advisory_xact_lock(hashtext('place_tenants|' || new.place_id::text || new.store_id::text));
    if exists (select 1 from public.place_tenants t
                where t.place_id = new.place_id and t.store_id = new.store_id and t.id <> new.id and not t.is_void
                  and coalesce(t.valid_from, '-infinity'::date) <= coalesce(new.valid_to, 'infinity'::date)
                  and coalesce(t.valid_to, 'infinity'::date) >= coalesce(new.valid_from, '-infinity'::date)) then
      raise exception '同じ店の期間が重なっています' using errcode = '23P01';
    end if;
  end if;
  return new;
end $$;

-- 変更の記録（書き込みと同じ処理の中で残るので、記録だけ抜けることはない）
create or replace function public.place_log_write() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  insert into public.place_log (user_id, table_name, row_id, action, before, after)
  values (new.updated_by, tg_table_name, new.id, lower(tg_op), case when tg_op = 'UPDATE' then to_jsonb(old) end, to_jsonb(new));
  return new;
end $$;

drop trigger if exists place_tenants_guard_trg on public.place_tenants;
create trigger place_tenants_guard_trg before insert or update on public.place_tenants
  for each row execute function public.place_tenants_guard();
drop trigger if exists places_log_trg on public.places;
create trigger places_log_trg after insert or update on public.places for each row execute function public.place_log_write();
drop trigger if exists place_tenants_log_trg on public.place_tenants;
create trigger place_tenants_log_trg after insert or update on public.place_tenants for each row execute function public.place_log_write();

do $$
declare t text;
begin
  foreach t in array array['places','place_tenants','place_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end $$;
grant select, insert, update on public.places, public.place_tenants to service_role;   -- 物理削除はしない
grant select, insert on public.place_log to service_role;
revoke all on function public.place_tenants_guard() from public, anon, authenticated;
revoke all on function public.place_log_write() from public, anon, authenticated;

-- ---- 下書き: 今ある店（location_type='store'）ごとに物件を1つ。住所は物件カルテ（info.stores）から写す ----
do $$
declare s record; v_place uuid;
begin
  lock table public.place_tenants in share row exclusive mode;
  for s in
    select st.id, st.name, i.postal_code, i.address, i.building
      from public.stores st
      left join lateral (
        select x.postal_code, x.address, x.building from info.stores x
         where x.hub_store_id = st.id and x.is_active
         order by (nullif(btrim(x.address), '') is null), x.created_at limit 1) i on true
     where st.location_type = 'store'
       and not exists (select 1 from public.place_tenants t where t.store_id = st.id)
     order by st.sort_order, st.name
  loop
    insert into public.places (name, postal_code, address, building)
    values (left(coalesce(nullif(btrim(s.building), ''), s.name || 'の場所'), 80),
            nullif(btrim(s.postal_code), ''), nullif(btrim(s.address), ''), nullif(btrim(s.building), ''))
    returning id into v_place;
    insert into public.place_tenants (place_id, store_id) values (v_place, s.id);
  end loop;
end $$;

-- ---- 読み取り: 物件にいた店の、月ごとの数字（いま経営ダッシュボード・集客が使っている集計をそのまま読む）----
--   売上   = kd_store_monthly_summary.sales
--   口コミ = google_review_store_kpi(店, その月の最後の記録の日)。本文は返さない
--   広告・予約 = shukyaku_ads_month（行にするのは Edge Function の buildAds）
--   物件にいた期間にかからない月は返さない
create or replace function public.place_history(p_place uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_ids uuid[]; v_from text; v_to text := to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM'); v_months jsonb; v_ads jsonb;
begin
  select array_agg(distinct store_id) into v_ids from place_tenants where place_id = p_place and not is_void and store_id is not null;
  if v_ids is null then
    return jsonb_build_object('from', null, 'to', v_to, 'months', '[]'::jsonb, 'ads', null);
  end if;
  select min(ym) into v_from from (
    select min(year_month) as ym from kd_store_monthly_summary where store_id = any(v_ids)
    union all select min(year_month) from ad_costs where store_id = any(v_ids)
    union all select min(year_month) from ad_effects where store_id = any(v_ids)
    union all select min(year_month) from pl_entries where store_id = any(v_ids) and item = '広告宣伝費' and deleted_at is null and source like '自動｜%'
    union all select to_char(min(visit_date), 'YYYY-MM') from rsv_reservations where store_id = any(v_ids)
    union all select to_char(min(as_of_date), 'YYYY-MM') from google_review_store_daily_v where store_id = any(v_ids)
  ) x where ym ~ '^20\d\d-(0[1-9]|1[0-2])$';
  if v_from is null or v_from > v_to then
    return jsonb_build_object('from', null, 'to', v_to, 'months', '[]'::jsonb, 'ads', null);
  end if;

  with mon as (
    select to_char(g, 'YYYY-MM') as ym, g::date as m0, (g + interval '1 month - 1 day')::date as m1
      from generate_series((v_from || '-01')::timestamp, (v_to || '-01')::timestamp, interval '1 month') g
  ), sm as (
    select s.store_id, mon.ym, mon.m0, mon.m1 from unnest(v_ids) as s(store_id) cross join mon
     where exists (select 1 from place_tenants t where t.place_id = p_place and t.store_id = s.store_id and not t.is_void
                     and coalesce(t.valid_from, '-infinity'::date) <= mon.m1 and coalesce(t.valid_to, 'infinity'::date) >= mon.m0)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'store_id', sm.store_id, 'ym', sm.ym,
           'sales', (select k.sales from kd_store_monthly_summary k where k.store_id = sm.store_id and k.year_month = sm.ym),
           'review_total', (r.j->>'total')::int, 'review_rating', (r.j->>'rating')::numeric,
           'review_inc', (r.j->>'month_inc')::int, 'review_date', d.day) order by sm.ym, sm.store_id), '[]'::jsonb)
    into v_months
    from sm
    left join lateral (select max(v.as_of_date) as day from google_review_store_daily_v v
                        where v.store_id = sm.store_id and v.as_of_date between sm.m0 and sm.m1) d on true
    left join lateral (select google_review_store_kpi(sm.store_id, d.day) as j where d.day is not null) r on true;

  v_ads := shukyaku_ads_month(v_ids, v_from, v_to);
  return jsonb_build_object('from', v_from, 'to', v_to, 'months', v_months, 'ads', v_ads);
end $$;
revoke all on function public.place_history(uuid) from public, anon, authenticated;
grant execute on function public.place_history(uuid) to service_role;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', v.k, 'excluded', '物件の履歴。service_role だけが読み書き。Edge Function place-history はマスターだけ'
  from (values ('places','none'), ('place_tenants','store_id'), ('place_log','none')) v(t, k)
on conflict (table_name) do nothing;

commit;
