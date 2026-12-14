-- 上の新設を元に戻す（履歴の中身も消えるので、データが入ったあとは使わない）
begin;
drop function if exists public.store_lease_corporation_change(uuid, uuid, date, text);
drop function if exists public.store_lease_corporation_on(uuid, date);
drop table if exists public.store_lease_corporation_periods;
drop function if exists public.store_lease_periods_guard();
commit;
