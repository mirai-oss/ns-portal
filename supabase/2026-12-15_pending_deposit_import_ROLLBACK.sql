-- 戻し: 関数を段階1の版に戻す（2026-12-15_corp_switch_stage1.sql の hq_pending_by_corp を再実行）→ 記録の表を消す
begin;
drop table if exists public.deposit_check_log;
commit;
-- ※先に 2026-12-15_corp_switch_stage1.sql の hq_pending_by_corp の定義を流し直すこと（表を消す前に関数が参照している）
