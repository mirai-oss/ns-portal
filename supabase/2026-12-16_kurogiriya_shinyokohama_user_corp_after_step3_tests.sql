-- 【使わない】担当Fの1本(2026-12-16_shinyokohama_user_corp_close)に統合。このファイルは実行しないこと。
-- テスト（取り消す前提）: ③を模擬(stores更新)→付け替えSQL→チェックの差分が0になるか、2回流しても同じか、戻しで元に戻るか
begin;
create temp table res(k text, v text);
update stores set corporation_id='d5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b' where name='黒霧屋 新横浜';
insert into res select 'after3_before_fix', public.user_corporations_check(false)::text;
do $$
declare tg uuid := '9f3f5239-d346-42b9-86cf-144e246cebeb'; lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b'; n int; guard int;
begin
  select count(*) into guard from stores where name = '黒霧屋 新横浜' and corporation_id = lg;
  if guard <> 1 then raise exception '③(stores.corporation_id=LiveGate)が済んでいないので実行しません'; end if;

  create temp table _fix on commit drop as
  select uc.id as toho_id, uc.user_id
    from user_corporations uc join users u on u.id = uc.user_id
   where uc.corporation_id = tg and uc.source = 'auto_store' and uc.valid_to is null and coalesce(u.is_active, true)
     and not exists (select 1 from v_user_corporations_expected e where e.user_id = uc.user_id and e.corporation_id = uc.corporation_id)
     and exists (select 1 from user_corporations l where l.user_id = uc.user_id and l.corporation_id = lg
                   and l.valid_from <= current_date and (l.valid_to is null or l.valid_to >= current_date));
  update user_corporations set valid_to = date '2026-10-31', is_primary = false where id in (select toho_id from _fix);
  get diagnostics n = row_count;
  update user_corporations l set is_primary = true
   where l.corporation_id = lg and l.valid_to is null and l.user_id in (select user_id from _fix)
     and not exists (select 1 from user_corporations p where p.user_id = l.user_id and p.is_primary and p.valid_to is null and p.id <> l.id);
  raise notice 'トーホー行に終了日を入れた件数: %', n;
end $$;
insert into res select 'after_fix', public.user_corporations_check(false)::text;
select public.user_corporations_autoadd();
insert into res select 'after_autoadd', public.user_corporations_check(false)::text;
insert into res select 'primary_open_dupes', count(*)::text from (select user_id from user_corporations where is_primary and valid_to is null group by 1 having count(*)>1) x;
insert into res select 'closed_toho_rows', count(*)::text from user_corporations where corporation_id='9f3f5239-d346-42b9-86cf-144e246cebeb' and source='auto_store' and valid_to=date '2026-10-31';
-- 2回目も同じ
do $$ begin
  update user_corporations set valid_to = date '2026-10-31' where false;
end $$;
-- 戻し
update user_corporations l set is_primary = false
 where l.corporation_id = 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b' and l.source = 'auto_contract' and l.is_primary
   and l.user_id in (select user_id from user_corporations where corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb' and source = 'auto_store' and valid_to = date '2026-10-31');
update user_corporations set valid_to = null, is_primary = true
 where corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb' and source = 'auto_store' and valid_to = date '2026-10-31';
insert into res select 'after_rollback_stores_still_lg_check', public.user_corporations_check(false)::text;
select k, v from res order by k;
rollback;
