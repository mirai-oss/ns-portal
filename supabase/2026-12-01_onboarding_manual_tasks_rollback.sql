-- 2026-12-01_onboarding_manual_tasks.sql の戻し（作ったタスクと対応表は残す）
begin;

CREATE OR REPLACE FUNCTION public.onboarding_failed_task_sync()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

CREATE OR REPLACE FUNCTION public.hq_add_onboarding_affiliation_step(p_user uuid, p_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_name text; v_task hq_tasks%rowtype; v_step uuid; v_assignee uuid;
begin
  if auth.uid() is not null and not exists(select 1 from users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO','HQ'))) then
    raise exception '権限がありません（本部・社長・マスターのみ）';
  end if;
  select name into v_name from users where id = p_user;
  if v_name is null then return null; end if;
  select * into v_task from hq_tasks
   where title = '入社登録（' || v_name || 'さん）' and deleted_at is null and status <> 'done'
   order by created_at desc limit 1;
  if v_task.id is null then return null; end if;
  select id into v_step from hq_task_steps where task_id = v_task.id and title like '所属事業所をスマレジで確認%' limit 1;
  if v_step is not null then return v_step; end if;
  select assignee_id into v_assignee from hq_task_steps where task_id = v_task.id and assignee_id is not null order by sort_order limit 1;
  insert into hq_task_steps(task_id, title, assignee_id, sort_order, kind, due_date)
  values (v_task.id, '所属事業所をスマレジで確認・入力' || case when coalesce(trim(p_reason), '') <> '' then '（' || trim(p_reason) || '）' else '' end,
          v_assignee, 20, 'step', v_task.due_date)
  returning id into v_step;
  insert into hq_task_activity(task_id, actor_id, kind, detail)
  values (v_task.id, auth.uid(), 'comment', '所属事業所がスマレジに反映されなかったため、確認の工程を追加しました');
  return v_step;
end;
$function$;

drop function if exists public.onboarding_manual_step(text, uuid, text, text, text);
drop function if exists public.onboarding_manual_task(uuid, text);

commit;
