-- 2026-12-01_onboarding_task_transfer.sql の戻し
begin;

do $do$
declare d text; v_old text := '/*hire-flow*/ if p_user_id is not null and exists (select 1 from app_settings'; v_new text := '/*hire-flow*/ if exists (select 1 from app_settings';
begin
  d := pg_get_functiondef('public.hq_create_onboarding_task(text,text,text,text,date,uuid)'::regprocedure);
  if position(v_old in d) = 0 then return; end if;
  execute replace(d, v_old, v_new);
end $do$;

update app_settings set value = value || jsonb_build_object('account_ui_read_enabled', false), updated_at = now() where key = 'onboarding_alerts';

commit;
