begin;
-- 履歴は削除できない決まり（トリガー）のため、戻すときは一時的にトリガーを外す。実行は社長OKのうえ、担当Fのみ
alter table public.store_corporation_periods disable trigger store_corp_periods_guard_trg;
delete from public.store_corporation_periods where store_id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb' and valid_from = date '2026-11-01';
update public.store_corporation_periods set valid_to = null where store_id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb' and valid_to = date '2026-10-31';
alter table public.store_corporation_periods enable trigger store_corp_periods_guard_trg;
commit;
