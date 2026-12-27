-- 1/1 の前だけ使える。足した注意書きの欄だけを、予約から外す
begin;
update public.shp_scheduled set changes = changes - 'reserve_note' - 'dress_code' - 'cancel_rule', expected = expected - 'reserve_note' - 'dress_code' - 'cancel_rule' where run_on = '2027-01-01' and queued_at is null;
delete from public.shp_scheduled where run_on = '2027-01-01' and queued_at is null and changes = '{}';
delete from public.crs_scheduled_changes where run_on = '2027-01-01' and queued_at is null and course_id in (select id from public.crs_courses where apply_from = '2027-01-01' and family_id in ('5b8eeada-d4b6-44a8-a3e8-cf331b243643', '8d3cac93-8cbb-4429-a32d-e2c60ca75980', '56b342c6-751d-4cb9-95b7-f93eda66438e', 'fc9cfa5c-ed1e-4d5a-a6d0-d139623aa1e6'));
commit;
-- 台帳の 1/1 からの行は、画面の「予定をやめる」で消す
