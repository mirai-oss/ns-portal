-- =============================================================
-- 2026-11-30 入社の流れの直し（担当D・社長指示）
--   ① 登録は済んだのに Slack の投稿が始まっていない人を、サーバー側で 10 分ごとに拾う（本人の画面が閉じても流れる）
--      あわせて、入社案内の LINE が届いていない応募者に 1 回だけ送り直す
--   ② 本部タスクは、スマレジに手で入れる必要が出た項目だけ作る
--   切り替え: app_settings.onboarding_slack に format=v2（親投稿の新しい形）・task_mode=failed_only・auto_open_since（この時刻より後の登録だけ拾う）
--   戻し方: 2026-11-30_onboarding_hire_flow_rollback.sql
--   ※ EF onboarding-notify を先に反映してから適用する
-- =============================================================
begin;

create or replace function public.onboarding_open_missing()
 returns jsonb language plpgsql security definer set search_path to 'public', 'net', 'extensions'
as $function$
declare
  c_base constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_cfg jsonb; v_since timestamptz; v_secret text; r record; n_open int := 0; n_msg int := 0;
begin
  select value into v_cfg from app_settings where key = 'onboarding_slack';
  if coalesce((v_cfg ->> 'enabled')::boolean, false) is not true then return jsonb_build_object('ok', true, 'skipped', 'disabled'); end if;
  v_since := nullif(v_cfg ->> 'auto_open_since', '')::timestamptz;
  if v_since is null then return jsonb_build_object('ok', true, 'skipped', 'not_started'); end if;
  v_since := greatest(v_since, now() - interval '3 days');
  select nullif(btrim(value), '') into v_secret from app_secrets where key = 'notify_slack_secret';
  if v_secret is null then raise warning 'onboarding_open_missing: notify_slack_secret が未設定'; return jsonb_build_object('ok', false, 'error', 'no_secret'); end if;

  -- 登録の 3 分後から対象（本人の画面からの通知を先に待つ）。親投稿がまだ無いものは、何度呼んでも 1 つだけ（open は重ねて呼べる）
  for r in
    select u.id from users u
     where u.is_active
       and exists (select 1 from invitations i where i.used_by = u.id and i.used_at >= v_since and i.used_at < now() - interval '3 minutes')
       and not exists (select 1 from onboarding_workflows w where w.user_id = u.id and (w.slack_parent_ts is not null or w.status <> 'registering'))
     limit 10
  loop
    perform net.http_post(url := c_base || 'onboarding-notify',
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', v_secret),
      body := jsonb_build_object('op', 'open', 'user_id', r.id, 'source', 'sweep'), timeout_milliseconds := 60000);
    n_open := n_open + 1;
  end loop;

  -- 入社案内の LINE（応募者から入った人）。送り直しは 1 回だけ（控え onboarding_events.join_msg.sweep）
  for r in
    select w.id as workflow_id, i.token
      from invitations i
      join applicants a on a.invite_token = i.token
      join onboarding_workflows w on w.user_id = i.used_by
     where i.used_at >= v_since and i.used_at < now() - interval '3 minutes'
       and a.line_user_id is not null and a.join_msg_sent_at is null
       and not exists (select 1 from onboarding_events e where e.workflow_id = w.id and e.kind = 'join_msg.sweep')
     limit 10
  loop
    insert into onboarding_events(workflow_id, kind, via, payload) values (r.workflow_id, 'join_msg.sweep', 'auto', jsonb_build_object('at', now()));
    perform net.http_post(url := c_base || 'line-webhook',
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon),
      body := jsonb_build_object('action', 'join_done', 'invite_token', r.token), timeout_milliseconds := 30000);
    n_msg := n_msg + 1;
  end loop;
  return jsonb_build_object('ok', true, 'opened', n_open, 'join_messages', n_msg);
end $function$;

create or replace function public.onboarding_failed_task_sync()
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare
  v_cfg jsonb; v_since timestamptz; r record; v_task uuid; v_step uuid; v_assignee uuid; v_corp text; v_title text; v_label text; n int := 0;
  v_today date := (now() at time zone 'Asia/Tokyo')::date;
begin
  select value into v_cfg from app_settings where key = 'onboarding_slack';
  if coalesce(v_cfg ->> 'task_mode', '') <> 'failed_only' then return jsonb_build_object('ok', true, 'skipped', 'mode'); end if;
  v_since := nullif(v_cfg ->> 'auto_open_since', '')::timestamptz;
  if v_since is null then return jsonb_build_object('ok', true, 'skipped', 'not_started'); end if;
  -- 担当は、直近の入社登録タスクの担当を引き継ぐ（氏名は書かない）
  select st.assignee_id into v_assignee from hq_task_steps st join hq_tasks t on t.id = st.task_id join users u on u.id = st.assignee_id
   where t.title like '入社登録%' and u.is_active order by st.created_at desc limit 1;

  for r in
    select i.id as item_id, i.item_key, w.id as workflow_id, w.hq_task_id, w.user_id, u.name, w.store_ids
      from onboarding_items i
      join onboarding_workflows w on w.id = i.workflow_id
      join users u on u.id = w.user_id
     where w.status = 'registering' and w.created_at >= v_since and i.hq_task_step_id is null
       and ((i.state = 'failed' and i.item_key in ('smaregi_staff', 'wage', 'commute_set', 'withholding_tax', 'web_payslip', 'email'))
         or (i.state = 'manual_required' and i.item_key in ('commute_set', 'withholding_tax', 'web_payslip', 'email')))
     order by w.created_at, i.item_key
  loop
    begin
      v_label := case r.item_key when 'smaregi_staff' then 'スマレジ従業員の作成' when 'wage' then '時給・給与' when 'commute_set' then '交通費'
                   when 'withholding_tax' then '源泉所得税' when 'web_payslip' then 'Web給与明細の表示' else 'メールアドレス' end;
      v_title := '入社登録の手入力（' || r.name || 'さん）';
      select t.id into v_task from hq_tasks t
       where t.deleted_at is null and t.status <> 'done' and (t.id = r.hq_task_id or (t.related_user_id = r.user_id and t.title = v_title))
       order by (t.id = r.hq_task_id) desc nulls last, t.created_at desc limit 1;
      if v_task is null then
        select c.name into v_corp from stores s join corporations c on c.id = s.corporation_id where s.id = any(r.store_ids) order by s.sort_order limit 1;
        insert into hq_tasks (title, corp, freq, target_date, due_date, notes, description, visibility, created_by, related_user_id)
        values (v_title, coalesce(v_corp, 'トーホー'), 'once', v_today, v_today + 1, '', '自動入力ができなかった項目だけを載せています。', 'all', null, r.user_id)
        returning id into v_task;
        insert into hq_task_activity(task_id, actor_id, kind, detail) values (v_task, null, 'create', '入社登録の自動入力ができなかったため自動作成');
      end if;
      update onboarding_workflows set hq_task_id = v_task, updated_at = now() where id = r.workflow_id and hq_task_id is distinct from v_task;
      insert into hq_task_steps(task_id, title, assignee_id, sort_order, kind, due_date, procedure_note)
      values (v_task, 'スマレジに手入力：' || v_label, v_assignee, 10, 'step', v_today + 1,
              '自動入力ができませんでした。内容は管理システム（従業員ページ）で確認し、スマレジに入れたら完了にしてください。')
      returning id into v_step;
      update onboarding_items set hq_task_step_id = v_step, updated_at = now() where id = r.item_id;
      n := n + 1;
    exception when others then
      raise warning 'onboarding_failed_task_sync（%）: %', r.workflow_id, sqlerrm;
    end;
  end loop;

  -- 項目が自動で完了したら、手入力の工程も完了にする
  update hq_task_steps s set completed_at = now()
    from onboarding_items i
   where i.hq_task_step_id = s.id and i.state = 'completed' and s.completed_at is null and s.title like 'スマレジに手入力：%';
  return jsonb_build_object('ok', true, 'steps', n);
end $function$;

revoke all on function public.onboarding_open_missing() from public, anon, authenticated;
revoke all on function public.onboarding_failed_task_sync() from public, anon, authenticated;

-- 既存の 3 つの関数は、本番の定義の該当箇所だけを書き換える（定義を丸ごと書き写さない）
do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.hq_create_onboarding_task(text,text,text,text,date,uuid)'::regprocedure);
  if position('/*hire-flow*/' in d) > 0 then return; end if;
  v_old := $o$  if p_name is null or trim(p_name) = '' then raise exception '氏名が必要です'; end if;
$o$;
  v_new := $n$  if p_name is null or trim(p_name) = '' then raise exception '氏名が必要です'; end if;
  /*hire-flow*/ if exists (select 1 from app_settings where key = 'onboarding_slack' and value ->> 'task_mode' = 'failed_only' and coalesce((value ->> 'enabled')::boolean, false)) then return null; end if;
$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.hq_create_onboarding_task (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.onboarding_ensure_slack_step(uuid)'::regprocedure);
  if position('/*hire-flow*/' in d) > 0 then return; end if;
  v_old := $o$begin
  select * into wf from onboarding_workflows$o$;
  v_new := $n$begin
  /*hire-flow*/ if exists (select 1 from app_settings where key = 'onboarding_slack' and value ->> 'task_mode' = 'failed_only' and coalesce((value ->> 'enabled')::boolean, false)) then return; end if;
  select * into wf from onboarding_workflows$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_ensure_slack_step (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.onboarding_hq_step_sync()'::regprocedure);
  if position('/*hire-flow*/' in d) > 0 then return; end if;
  v_old := $o$where hq_task_step_id = new.id and item_key = 'email' limit 1;$o$;
  v_new := $n$where hq_task_step_id = new.id and (item_key = 'email' or new.title like 'スマレジに手入力：%') /*hire-flow*/ limit 1;$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_hq_step_sync (1)'; end if;
  d := replace(d, v_old, v_new);
  v_old := $o$values (it.workflow_id, 'email', 'item.state'$o$;
  v_new := $n$values (it.workflow_id, it.item_key, 'item.state'$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_hq_step_sync (2)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

update app_settings set value = value || jsonb_build_object('format', 'v2', 'task_mode', 'failed_only', 'auto_open_since', now()), updated_at = now()
 where key = 'onboarding_slack';

select cron.schedule('onboarding-open-missing', '3-59/10 * * * *', 'select public.onboarding_open_missing(); select public.onboarding_failed_task_sync();');

commit;
