-- テスト（本番DB上で取引内・最後に全部取り消し＝何も残らない）。本体→初期データ→hq_corps→確認→初期データ再実行→ROLLBACK
begin;
-- 人と法人の所属（user_corporations）と、法人の見える範囲の共通関数。
-- 設計書: docs/設計書_人と法人の所属_user_corporations_2026-12-14.md
-- 足すだけ（既存の表・RLS・画面は変えない）。戻し: 2026-12-14_user_corporations_ROLLBACK.sql
-- 初期データは別ファイル（_backfill.sql）。法人一覧の一本化は別ファイル（_hq_corps_view.sql）。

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


-- 初期データ（user_corporations）。実行前にドライラン（件数）を社長に見せ、承認後に適用する。
-- 何度流しても重複しない（on conflict do nothing）。手動の行（source=manual）は触らない。

insert into public.user_corporations (user_id, corporation_id, corp_role, is_primary, valid_from, source)
select e.user_id, e.corporation_id, u.role, false, date '2000-01-01', e.source
from public.v_user_corporations_expected e join public.users u on u.id = e.user_id
on conflict (user_id, corporation_id, valid_from) do nothing;

-- 主たる所属: 所属店舗の主店舗の法人。複数あれば法人コード順で先頭。なければ主なしのまま。
with pick as (
  select distinct on (e.user_id) e.user_id, e.corporation_id
  from public.v_user_corporations_expected e join public.corporations c on c.id = e.corporation_id
  where e.is_primary order by e.user_id, c.sort_order, c.corp_code)
update public.user_corporations uc set is_primary = true
from pick where uc.user_id = pick.user_id and uc.corporation_id = pick.corporation_id
  and uc.valid_to is null and not exists (select 1 from public.user_corporations x where x.user_id = uc.user_id and x.is_primary and x.valid_to is null);

-- 法人一覧の一本化: hq_corps（corporations と同じ4行・FK参照なし）を、corporations を映すビューに置き換える。
-- 旧表は hq_corps_old_20261214 に名前を変えて残す（1か月後に削除）。戻し: ROLLBACK ファイル。

alter table public.hq_corps rename to hq_corps_old_20261214;
create view public.hq_corps with (security_invoker = true) as
  select id, coalesce(display_name, name) as name, is_active, sort_order, created_at from public.corporations;
revoke all on public.hq_corps from anon, authenticated;
grant select on public.hq_corps to authenticated, service_role, ai_reader;


create temp table res(k text, v text);
insert into res select 'expected_rows', count(*)::text from v_user_corporations_expected;
insert into res select 'rows_'||source, count(*)::text from user_corporations group by source;
insert into res select 'active_users_without_row', count(*)::text from users u where coalesce(u.is_active,true) and not exists (select 1 from user_corporations x where x.user_id=u.id);
insert into res select 'users_with_2plus_primary', count(*)::text from (select user_id from user_corporations where is_primary and valid_to is null group by 1 having count(*)>1) t;
insert into res select 'users_with_primary', count(distinct user_id)::text from user_corporations where is_primary;
insert into res select 'hq_corps_view_rows_match', (select count(*) from hq_corps h join corporations c on c.id=h.id)::text||'/'||(select count(*) from hq_corps)::text;
insert into res select 'anon_can_select', has_table_privilege('anon','public.user_corporations','select')::text;
insert into res select 'authenticated_can_write', has_table_privilege('authenticated','public.user_corporations','insert')::text;
-- 関数の動作: CEO(マスター)・一般の1法人の人・2法人にまたがる人
do $$
declare ceo uuid; one uuid; two uuid; s uuid; c_other uuid; c_own uuid;
begin
  select id into ceo from users where is_master and coalesce(is_active,true) limit 1;
  select user_id into one from user_corporations group by user_id having count(*)=1 limit 1;
  select user_id into two from user_corporations u join users x on x.id=u.user_id where not x.is_master and x.role='AL' group by user_id having count(*)=2 limit 1;
  perform set_config('request.jwt.claim.sub', ceo::text, true);
  insert into res select 'ceo_my_corp_count', count(*)::text from my_corp_ids();
  insert into res select 'ceo_is_corp_admin_all', (select bool_and(is_corp_admin(c.id)) from corporations c where c.is_active)::text;
  perform set_config('request.jwt.claim.sub', one::text, true);
  select corporation_id into c_own from user_corporations where user_id=one limit 1;
  select id into c_other from corporations where id<>c_own and is_active limit 1;
  select id into s from stores where corporation_id=c_own and is_active limit 1;
  insert into res values ('one_corp_count',(select count(*) from my_corp_ids())::text),
    ('one_can_see_own_corp', can_see_corp(c_own)::text), ('one_can_see_other_corp', can_see_corp(c_other)::text),
    ('one_can_see_own_store', can_see_store(s)::text), ('one_is_corp_admin_own', is_corp_admin(c_own)::text);
  perform set_config('request.jwt.claim.sub', two::text, true);
  insert into res values ('two_corp_count',(select count(*) from my_corp_ids())::text);
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000000', true);
  insert into res values ('nobody_corp_count',(select count(*) from my_corp_ids())::text), ('nobody_can_see_corp', can_see_corp(c_own)::text);
end $$;
-- 同じバックフィルをもう一度流しても増えない
insert into res select 'rows_before_rerun', count(*)::text from user_corporations;

-- 初期データ（user_corporations）。実行前にドライラン（件数）を社長に見せ、承認後に適用する。
-- 何度流しても重複しない（on conflict do nothing）。手動の行（source=manual）は触らない。

insert into public.user_corporations (user_id, corporation_id, corp_role, is_primary, valid_from, source)
select e.user_id, e.corporation_id, u.role, false, date '2000-01-01', e.source
from public.v_user_corporations_expected e join public.users u on u.id = e.user_id
on conflict (user_id, corporation_id, valid_from) do nothing;

-- 主たる所属: 所属店舗の主店舗の法人。複数あれば法人コード順で先頭。なければ主なしのまま。
with pick as (
  select distinct on (e.user_id) e.user_id, e.corporation_id
  from public.v_user_corporations_expected e join public.corporations c on c.id = e.corporation_id
  where e.is_primary order by e.user_id, c.sort_order, c.corp_code)
update public.user_corporations uc set is_primary = true
from pick where uc.user_id = pick.user_id and uc.corporation_id = pick.corporation_id
  and uc.valid_to is null and not exists (select 1 from public.user_corporations x where x.user_id = uc.user_id and x.is_primary and x.valid_to is null);


insert into res select 'rows_after_rerun', count(*)::text from user_corporations;
select k, v from res order by k;

rollback;
