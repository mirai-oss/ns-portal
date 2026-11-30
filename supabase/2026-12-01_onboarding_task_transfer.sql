-- =============================================================
-- 2026-12-01 移籍・兼務の入社登録タスクを今までどおり出す／本人アカウントの登録の自動確認をオン（担当D・社長承認）
--   ① hq_create_onboarding_task: 「手入力が要る項目だけ」にするのは、従業員の id を渡す呼び方（新しい入社）だけ。
--      id を渡さない呼び方（移籍・兼務の他法人への入社登録）は、今までどおりタスクを作る
--   ② onboarding_alerts.account_ui_read_enabled = true（1 日 1 回、管理画面を読むだけ。登録済みなら項目を完了にする）
--   戻し方: 2026-12-01_onboarding_task_transfer_rollback.sql
-- =============================================================
begin;

do $do$
declare d text; v_old text := '/*hire-flow*/ if exists (select 1 from app_settings'; v_new text := '/*hire-flow*/ if p_user_id is not null and exists (select 1 from app_settings';
begin
  d := pg_get_functiondef('public.hq_create_onboarding_task(text,text,text,text,date,uuid)'::regprocedure);
  if position(v_new in d) > 0 then return; end if;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません'; end if;
  execute replace(d, v_old, v_new);
end $do$;

update app_settings set value = value || jsonb_build_object('account_ui_read_enabled', true), updated_at = now() where key = 'onboarding_alerts';

commit;
