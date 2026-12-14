-- 人と法人の所属（user_corporations）と、法人の見える範囲の共通関数。
-- 設計書: docs/設計書_人と法人の所属_user_corporations_2026-12-14.md
-- 足すだけ（既存の表・RLS・画面は変えない）。戻し: 2026-12-14_user_corporations_ROLLBACK.sql
-- 初期データは別ファイル（_backfill.sql）。法人一覧の一本化は別ファイル（_hq_corps_view.sql）。
begin;

create table if not exists public.user_corporations (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id),
  corporation_id uuid not null references public.corporations(id),
  corp_role      text,
  is_primary     boolean not null default false,
  valid_from     date not null default current_date,
  valid_to       date,
  source         text not null default 'manual' check (source in ('auto_store','auto_contract','auto_group','manual')),
  created_at     timestamptz not null default now(),
  created_by     uuid,
  constraint user_corporations_period_chk check (valid_to is null or valid_to >= valid_from),
  constraint user_corporations_uniq unique (user_id, corporation_id, valid_from)
);
create unique index if not exists user_corporations_one_primary
  on public.user_corporations (user_id) where is_primary and valid_to is null;
create index if not exists user_corporations_corp_idx on public.user_corporations (corporation_id);

alter table public.user_corporations enable row level security;
revoke all on public.user_corporations from anon, authenticated;
grant select on public.user_corporations to authenticated;
grant all on public.user_corporations to service_role;

drop policy if exists uc_read_own on public.user_corporations;
create policy uc_read_own on public.user_corporations for select to authenticated
  using (user_id = auth.uid() or public.my_role() in ('CEO','HQ'));

-- いま有効な、ログイン中の人の法人ID
create or replace function public.my_corp_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select uc.corporation_id from user_corporations uc
  where uc.user_id = auth.uid() and uc.valid_from <= current_date
    and (uc.valid_to is null or uc.valid_to >= current_date)
$$;

create or replace function public.can_see_corp(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select c is not null and exists (select 1 from user_corporations uc
    where uc.user_id = auth.uid() and uc.corporation_id = c and uc.valid_from <= current_date
      and (uc.valid_to is null or uc.valid_to >= current_date))
$$;

-- 店舗の「今日の法人」（期間履歴を優先、なければ stores.corporation_id）
create or replace function public.store_corp_today(s uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select p.corporation_id from store_corporation_periods p where p.store_id = s
       and p.valid_from <= current_date and (p.valid_to is null or p.valid_to >= current_date)
       order by p.valid_from desc limit 1),
    (select st.corporation_id from stores st where st.id = s))
$$;

create or replace function public.can_see_store(s uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_see_corp(public.store_corp_today(s))
$$;

create or replace function public.is_corp_admin(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_see_corp(c) and (
    exists (select 1 from users u where u.id = auth.uid() and u.is_master)
    or exists (select 1 from user_corporations uc where uc.user_id = auth.uid() and uc.corporation_id = c
         and uc.corp_role in ('CEO','HQ') and uc.valid_from <= current_date
         and (uc.valid_to is null or uc.valid_to >= current_date)))
$$;

revoke all on function public.my_corp_ids(), public.can_see_corp(uuid), public.store_corp_today(uuid),
  public.can_see_store(uuid), public.is_corp_admin(uuid) from public, anon;
grant execute on function public.my_corp_ids(), public.can_see_corp(uuid), public.store_corp_today(uuid),
  public.can_see_store(uuid), public.is_corp_admin(uuid) to authenticated, service_role;

-- 「有るべき所属」: 所属店舗・スマレジ契約・本部(CEO/HQ/マスター)から計算（毎朝の差分チェックと初期データの元）
create or replace view public.v_user_corporations_expected with (security_invoker = true) as
with act as (select id, role, is_master from users where coalesce(is_active, true)),
st as (select us.user_id, s.corporation_id, bool_or(us.is_primary) as is_primary
         from user_stores us join stores s on s.id = us.store_id
         where s.corporation_id is not null group by 1, 2),
ct as (select l.user_id, c.corporation_id
         from employee_smaregi_links l join smaregi_contracts c on c.contract_id = l.contract_id
         where c.corporation_id is not null and (l.effective_to is null or l.effective_to >= current_date)
         group by 1, 2),
grp as (select a.id as user_id, c.id as corporation_id from act a cross join corporations c
         where c.is_active and (a.is_master or a.role in ('CEO','HQ'))),
u as (
  select user_id, corporation_id, 'auto_group'::text as source, 1 as pri, false as is_primary from grp
  union all select user_id, corporation_id, 'auto_store', 2, is_primary from st where user_id in (select id from act)
  union all select user_id, corporation_id, 'auto_contract', 3, false from ct where user_id in (select id from act))
select distinct on (user_id, corporation_id) user_id, corporation_id, source,
       bool_or(is_primary) over (partition by user_id, corporation_id) as is_primary
from u order by user_id, corporation_id, pri;
revoke all on public.v_user_corporations_expected from anon, authenticated;
grant select on public.v_user_corporations_expected to service_role;

commit;
