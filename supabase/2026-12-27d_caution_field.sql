-- 鶏武者 新横浜のぐるなび コース4: ネット予約の「利用条件」の「※12月利用不可」も、1/1 に外す（社長の了解 2026-12-27）
--   もう置いてある 1/1 の予約に、欄を1つ足すだけ。先に、お店のパソコンの lib/media/gnavi.js に COURSE_CAUTION を書けるようにしてから流す。流し直し禁止
begin;
do $do$
declare n int;
begin
  update crs_scheduled_changes set changes = changes || jsonb_build_object('COURSE_CAUTION', '金土祝前日は2時間制週末料金+550円'),
         expected = expected || jsonb_build_object('COURSE_CAUTION', '金土祝前日は2時間制週末料金+550円　※12月利用不可')
   where id = '36d68317-ff77-480d-8488-fd781e140b47' and queued_at is null and run_on = '2027-01-01' and not changes ? 'COURSE_CAUTION';
  get diagnostics n = row_count; if n <> 1 then raise exception '予約 %', n; end if;
end $do$;
commit;
