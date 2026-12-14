-- 初期データ（user_corporations）。実行前にドライラン（件数）を社長に見せ、承認後に適用する。
-- 何度流しても重複しない（on conflict do nothing）。手動の行（source=manual）は触らない。
begin;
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
commit;
