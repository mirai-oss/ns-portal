-- 戻し: 役員日報の2表から corporation_id の列を消す（列に法人を入れ始めたあとは、入れた印が消えるので注意）
begin;
alter table public.exec_report_threads    drop column if exists corporation_id;
alter table public.exec_report_dm_targets drop column if exists corporation_id;
commit;
