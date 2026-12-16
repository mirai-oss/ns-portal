-- 【使わない】担当Fの1本(2026-12-16_shinyokohama_user_corp_close)に統合。このファイルは実行しないこと。
-- 戻し: 上のSQLが終了日を入れたトーホー行(auto_store・終了日=2026-10-31)を元に戻す。主たる所属はトーホーへ戻し、LiveGate の主たる所属は外す。
-- ③を戻したあとに実行する（③が LiveGate のままだと、毎朝のチェックがまた差分を知らせます）。
begin;
update user_corporations l set is_primary = false
 where l.corporation_id = 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b' and l.source = 'auto_contract' and l.is_primary
   and l.user_id in (select user_id from user_corporations where corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb' and source = 'auto_store' and valid_to = date '2026-10-31');
update user_corporations set valid_to = null, is_primary = true
 where corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb' and source = 'auto_store' and valid_to = date '2026-10-31';
commit;
