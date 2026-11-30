-- 2026-11-30_onboarding_hire_flow.sql の戻し。作られた本部タスク・投稿は消さない
begin;
select cron.unschedule('onboarding-open-missing') where exists (select 1 from cron.job where jobname = 'onboarding-open-missing');
update app_settings set value = value - 'format' - 'task_mode' - 'auto_open_since', updated_at = now() where key = 'onboarding_slack';
drop function if exists public.onboarding_open_missing();
drop function if exists public.onboarding_failed_task_sync();

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.hq_create_onboarding_task(text,text,text,text,date,uuid)'::regprocedure);
  if position('/*hire-flow*/' in d) = 0 then return; end if;
  v_old := $o$  if p_name is null or trim(p_name) = '' then raise exception '氏名が必要です'; end if;
  /*hire-flow*/ if exists (select 1 from app_settings where key = 'onboarding_slack' and value ->> 'task_mode' = 'failed_only' and coalesce((value ->> 'enabled')::boolean, false)) then return null; end if;
$o$;
  v_new := $n$  if p_name is null or trim(p_name) = '' then raise exception '氏名が必要です'; end if;
$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.hq_create_onboarding_task (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.onboarding_ensure_slack_step(uuid)'::regprocedure);
  if position('/*hire-flow*/' in d) = 0 then return; end if;
  v_old := $o$begin
  /*hire-flow*/ if exists (select 1 from app_settings where key = 'onboarding_slack' and value ->> 'task_mode' = 'failed_only' and coalesce((value ->> 'enabled')::boolean, false)) then return; end if;
  select * into wf from onboarding_workflows$o$;
  v_new := $n$begin
  select * into wf from onboarding_workflows$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_ensure_slack_step (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.onboarding_hq_step_sync()'::regprocedure);
  if position('/*hire-flow*/' in d) = 0 then return; end if;
  v_old := $o$where hq_task_step_id = new.id and (item_key = 'email' or new.title like 'スマレジに手入力：%') /*hire-flow*/ limit 1;$o$;
  v_new := $n$where hq_task_step_id = new.id and item_key = 'email' limit 1;$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_hq_step_sync (1)'; end if;
  d := replace(d, v_old, v_new);
  v_old := $o$values (it.workflow_id, it.item_key, 'item.state'$o$;
  v_new := $n$values (it.workflow_id, 'email', 'item.state'$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_hq_step_sync (2)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

commit;
