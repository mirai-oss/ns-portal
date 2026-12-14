-- 戻し: team_stores 由来の行を消し、有るべき所属のビューと source の制約を元に戻す。
begin;
delete from public.user_corporations where source = 'auto_team';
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
alter table public.user_corporations drop constraint if exists user_corporations_source_check;
alter table public.user_corporations add constraint user_corporations_source_check
  check (source in ('auto_store','auto_contract','auto_group','manual'));
commit;
