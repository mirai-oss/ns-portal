-- =============================================================
-- 2026-12-01 入社する人の所属店舗を、自動でスマレジに登録する（担当D・社長指示）
--   手続きの開始時に EF onboarding-notify がすぐ登録する。できなかった分は、この見回りが 10 分おきに 3 回まで試す。
--   登録は「足すだけ」（スマレジの所属は外さない）。30 分たっても記録が無ければ、本部タスクに手入力の工程ができる
--   ★ EF smaregi-sync・onboarding-notify を先に反映してから適用する。戻し: 2026-12-01_onboarding_store_auto_rollback.sql
-- =============================================================
begin;

create or replace function public.onboarding_store_sync_auto()
 returns jsonb language plpgsql security definer set search_path to 'public', 'net', 'extensions'
as $function$
declare
  c_fn   constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/onboarding-notify';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_cfg jsonb; v_since timestamptz; v_secret text; r record; n int := 0;
begin
  select value into v_cfg from app_settings where key = 'onboarding_slack';
  if coalesce((v_cfg ->> 'enabled')::boolean, false) is not true then return jsonb_build_object('ok', true, 'skipped', 'disabled'); end if;
  v_since := nullif(v_cfg ->> 'auto_open_since', '')::timestamptz;
  if v_since is null then return jsonb_build_object('ok', true, 'skipped', 'not_started'); end if;
  select nullif(btrim(value), '') into v_secret from app_secrets where key = 'notify_slack_secret';
  if v_secret is null then return jsonb_build_object('ok', false, 'error', 'no_secret'); end if;
  for r in
    select w.id from onboarding_workflows w
      join onboarding_items i on i.workflow_id = w.id and i.item_key = 'smaregi_staff' and i.state = 'completed'
     where w.status = 'registering' and w.created_at >= v_since and w.contract_id is not null
       and exists (select 1 from user_stores us where us.user_id = w.user_id)
       and not exists (select 1 from staff_store_sync y where y.user_id = w.user_id and y.contract_id = w.contract_id)
       and (select count(*) from onboarding_events e where e.workflow_id = w.id and e.kind = 'store.auto_try') < 3
     order by w.created_at limit 10
  loop
    insert into onboarding_events(workflow_id, kind, via, payload) values (r.id, 'store.auto_try', 'auto', jsonb_build_object('at', now()));
    perform net.http_post(url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', v_secret),
      body := jsonb_build_object('op', 'store_sync', 'workflow_id', r.id), timeout_milliseconds := 60000);
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'requested', n);
end $function$;
revoke all on function public.onboarding_store_sync_auto() from public, anon, authenticated;

select cron.alter_job(job_id := jobid, command := 'select public.onboarding_open_missing(); select public.onboarding_store_sync_auto(); select public.onboarding_failed_task_sync();')
  from cron.job where jobname = 'onboarding-open-missing';

commit;
