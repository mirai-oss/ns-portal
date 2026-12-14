-- テスト（本番DB上で取引内・最後に全部取り消し）
begin;
-- 「有るべき所属」に、チームの担当店舗（users.team_id → team_stores → stores.corporation_id）由来の行を足す。
-- 社長決定(12/14): チーム長は、担当店舗なら法人が違っても見られる。今は漏れ0。今後の担当変更でずれないようにする。
-- 既存の行は変更しない。戻し: 2026-12-14_user_corporations_team_source_ROLLBACK.sql

alter table public.user_corporations drop constraint if exists user_corporations_source_check;
alter table public.user_corporations add constraint user_corporations_source_check
  check (source in ('auto_store','auto_contract','auto_group','auto_team','manual'));

create or replace view public.v_user_corporations_expected with (security_invoker = true) as
with act as (select id, role, is_master, team_id from users where coalesce(is_active, true)),
st as (select us.user_id, s.corporation_id, bool_or(us.is_primary) as is_primary
         from user_stores us join stores s on s.id = us.store_id
         where s.corporation_id is not null group by 1, 2),
ct as (select l.user_id, c.corporation_id
         from employee_smaregi_links l join smaregi_contracts c on c.contract_id = l.contract_id
         where c.corporation_id is not null and (l.effective_to is null or l.effective_to >= current_date)
         group by 1, 2),
tm as (select a.id as user_id, s.corporation_id
         from act a join team_stores ts on ts.team_id = a.team_id join stores s on s.id = ts.store_id
         where a.team_id is not null and s.corporation_id is not null group by 1, 2),
grp as (select a.id as user_id, c.id as corporation_id from act a cross join corporations c
         where c.is_active and (a.is_master or a.role in ('CEO','HQ'))),
u as (
  select user_id, corporation_id, 'auto_group'::text as source, 1 as pri, false as is_primary from grp
  union all select user_id, corporation_id, 'auto_store', 2, is_primary from st where user_id in (select id from act)
  union all select user_id, corporation_id, 'auto_contract', 3, false from ct where user_id in (select id from act)
  union all select user_id, corporation_id, 'auto_team', 4, false from tm)
select distinct on (user_id, corporation_id) user_id, corporation_id, source,
       bool_or(is_primary) over (partition by user_id, corporation_id) as is_primary
from u order by user_id, corporation_id, pri;


create temp table res(k text, v text);
insert into res select 'check_after_change', public.user_corporations_check(false)::text;
insert into res select 'expected_rows', count(*)::text from v_user_corporations_expected;
insert into res select 'expected_auto_team_rows_not_already_covered', count(*)::text from v_user_corporations_expected where source='auto_team';
insert into res select 'rows_in_table', count(*)::text from user_corporations;
-- 人工の変更: チームに他法人の店舗を足したら「足りない」が出るか
do $$
declare tm uuid; st uuid; tc uuid;
begin
  select team_id into tm from users where team_id is not null and role='TEAM' limit 1;
  select s.id into st from stores s where s.corporation_id is not null and s.is_active
    and s.corporation_id not in (select e.corporation_id from v_user_corporations_expected e join users u on u.id=e.user_id where u.team_id=tm) limit 1;
  if st is null then insert into res values ('sim','no_other_corp_store_to_add'); return; end if;
  insert into team_stores(team_id, store_id) values (tm, st);
  insert into res select 'after_team_gets_other_corp_store', public.user_corporations_check(false)::text;
end $$;
select k, v from res order by k;

rollback;
