-- =============================================================
-- 2026-12-01 自動でできなかったものは、本部タスクに工程を作る（担当D・社長指示）
--   対象: ①入社手続きの項目の失敗・手入力が必要・従業員が作られない・使えるメールが無い・1 日止まっている
--         ②交通費の経路が検索できない ③所属店舗がスマレジに登録されていない ④年末調整・扶養などの自動入力の失敗
--   拾うのは onboarding_slack.auto_open_since より後の入社・自動入力だけ。10 分おきの onboarding-open-missing から呼ばれる
--   戻し方: 2026-12-01_onboarding_manual_tasks_rollback.sql
-- =============================================================
begin;

create table if not exists public.onboarding_manual_task_links (
  key text primary key,                        -- 何が自動でできなかったか（重ねて作らないための鍵）
  user_id uuid not null,
  step_id uuid references public.hq_task_steps(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.onboarding_manual_task_links enable row level security;   -- ポリシーなし＝DB の中の関数と service_role だけ
revoke all on public.onboarding_manual_task_links from anon, authenticated;

-- その人の「手入力」の本部タスク（未完了があればそれ。無ければ作る）
create or replace function public.onboarding_manual_task(p_user uuid, p_prefix text default '入社登録の手入力')
 returns uuid language plpgsql security definer set search_path to 'public'
as $function$
declare v_name text; v_title text; v_task uuid; v_corp text; v_today date := (now() at time zone 'Asia/Tokyo')::date;
begin
  select name into v_name from users where id = p_user;
  if v_name is null then return null; end if;
  v_title := p_prefix || '（' || v_name || 'さん）';
  select t.id into v_task from hq_tasks t
   where t.deleted_at is null and t.status <> 'done'
     and (t.title = v_title or (p_prefix = '入社登録の手入力' and t.title = '入社登録（' || v_name || 'さん）'))
   order by t.created_at desc limit 1;
  if v_task is null then
    select c.name into v_corp from user_stores us join stores s on s.id = us.store_id join corporations c on c.id = s.corporation_id
     where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1;
    insert into hq_tasks (title, corp, freq, target_date, due_date, notes, description, visibility, created_by, related_user_id)
    values (v_title, coalesce(v_corp, 'トーホー'), 'once', v_today, v_today + 1, '', '自動でできなかった項目だけを載せています。', 'all', null, p_user)
    returning id into v_task;
    insert into hq_task_activity(task_id, actor_id, kind, detail) values (v_task, null, 'create', '自動でできなかった項目があるため自動作成');
  end if;
  return v_task;
end $function$;
revoke all on function public.onboarding_manual_task(uuid, text) from public, anon, authenticated;

-- 工程を 1 つ足す（鍵が同じものは 1 回だけ）
create or replace function public.onboarding_manual_step(p_key text, p_user uuid, p_prefix text, p_title text, p_note text)
 returns uuid language plpgsql security definer set search_path to 'public'
as $function$
declare v_task uuid; v_step uuid; v_assignee uuid; v_today date := (now() at time zone 'Asia/Tokyo')::date;
begin
  insert into onboarding_manual_task_links(key, user_id) values (p_key, p_user) on conflict (key) do nothing;
  if not found then return null; end if;
  v_task := public.onboarding_manual_task(p_user, p_prefix);
  if v_task is null then return null; end if;
  -- 担当は、直近の入社登録タスクの担当を引き継ぐ（氏名は書かない）
  select st.assignee_id into v_assignee from hq_task_steps st join hq_tasks t on t.id = st.task_id join users u on u.id = st.assignee_id
   where t.title like '入社登録%' and u.is_active order by st.created_at desc limit 1;
  insert into hq_task_steps(task_id, title, assignee_id, sort_order, kind, due_date, procedure_note)
  values (v_task, p_title, v_assignee, 10, 'step', v_today + 1, p_note) returning id into v_step;
  update onboarding_manual_task_links set step_id = v_step where key = p_key;
  return v_step;
end $function$;
revoke all on function public.onboarding_manual_step(text, uuid, text, text, text) from public, anon, authenticated;

create or replace function public.onboarding_failed_task_sync()
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare
  v_cfg jsonb; v_since timestamptz; r record; v_step uuid; n int := 0;
  c_retry constant text := '自動でできませんでした。内容は管理システム（従業員ページ）で確認し、スマレジに入れたら完了にしてください。';
begin
  select value into v_cfg from app_settings where key = 'onboarding_slack';
  if coalesce(v_cfg ->> 'task_mode', '') <> 'failed_only' then return jsonb_build_object('ok', true, 'skipped', 'mode'); end if;
  v_since := nullif(v_cfg ->> 'auto_open_since', '')::timestamptz;
  if v_since is null then return jsonb_build_object('ok', true, 'skipped', 'not_started'); end if;

  -- ① 入社手続きの項目で、自動でできなかったもの（失敗・手入力が必要・作られない・止まっている）
  for r in
    select i.id as item_id, i.item_key, w.id as workflow_id, w.user_id, x.reason
      from onboarding_items i
      join onboarding_workflows w on w.id = i.workflow_id
      left join employee_profiles p on p.user_id = w.user_id
      left join users u on u.id = w.user_id
      cross join lateral (select case
        when i.state = 'failed' and i.item_key in ('smaregi_staff', 'wage', 'commute_set', 'withholding_tax', 'web_payslip', 'email') then 'failed'
        when i.state = 'manual_required' and i.item_key in ('commute_set', 'withholding_tax', 'web_payslip', 'email') then 'failed'
        when i.item_key = 'smaregi_staff' and i.state = 'pending' and coalesce(p.smaregi_sync_status, '') <> 'skip'
             and (p.smaregi_sync_status = 'error' or w.created_at < now() - interval '30 minutes') then 'no_staff'
        when i.item_key = 'email' and i.state = 'pending' and coalesce(btrim(u.email), '') !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
             and exists (select 1 from onboarding_items s where s.workflow_id = w.id and s.item_key = 'smaregi_staff' and s.state = 'completed') then 'no_mail'
        when i.item_key in ('web_payslip', 'email') and i.state in ('pending', 'running', 'retry_wait')
             and exists (select 1 from onboarding_items s where s.workflow_id = w.id and s.item_key = 'smaregi_staff' and s.state = 'completed' and s.completed_at < now() - interval '24 hours') then 'stuck'
        when i.item_key in ('commute_set', 'withholding_tax') and i.state in ('running', 'retry_wait') and i.updated_at < now() - interval '24 hours' then 'stuck'
      end as reason) x
     where w.status = 'registering' and w.created_at >= v_since and i.hq_task_step_id is null and x.reason is not null
     order by w.created_at, i.item_key
  loop
    begin
      v_step := public.onboarding_manual_step('item:' || r.item_id, r.user_id, '入社登録の手入力',
        'スマレジに手入力：' || case r.item_key when 'smaregi_staff' then 'スマレジ従業員の作成' when 'wage' then '時給・給与' when 'commute_set' then '交通費'
                                 when 'withholding_tax' then '源泉所得税' when 'web_payslip' then 'Web給与明細の表示' else 'メールアドレス' end,
        case r.reason when 'no_staff' then 'スマレジの従業員がまだ作られていません。管理システムの従業員ページの「スマレジに再同期」を押すか、スマレジで作成して、完了にしてください。'
                      when 'no_mail' then '使えるメールアドレスがないため自動で入れられません。本人に確認して管理システムとスマレジに入れ、完了にしてください。'
                      when 'stuck' then '自動入力が 1 日たっても終わっていません（Mac mini の停止などの可能性）。スマレジの内容を確認し、入っていなければ手で入れて完了にしてください。'
                      else c_retry end);
      if v_step is not null then
        update onboarding_items set hq_task_step_id = v_step, updated_at = now() where id = r.item_id;
        update onboarding_workflows set hq_task_id = (select task_id from hq_task_steps where id = v_step), updated_at = now() where id = r.workflow_id;
        n := n + 1;
      end if;
    exception when others then raise warning 'onboarding_failed_task_sync 項目（%）: %', r.workflow_id, sqlerrm;
    end;
  end loop;

  -- ② 交通費の経路が自動で検索できなかった（本部が Slack で承認する）
  for r in
    select i.id as item_id, w.user_id
      from onboarding_items i join onboarding_workflows w on w.id = i.workflow_id
     where w.status = 'registering' and w.created_at >= v_since and i.item_key = 'commute_check' and i.state = 'manual_required' and i.payload ->> 'judgement' = 'search_failed'
  loop
    begin
      if public.onboarding_manual_step('commute:' || r.item_id, r.user_id, '入社登録の手入力', '対応：交通費の経路を確認（自動で検索できませんでした）',
           '本人の最寄り駅・店舗の最寄り駅を確認し、Slack の入社スレッドで承認してから「交通費を設定」を押してください。') is not null then n := n + 1; end if;
    exception when others then raise warning 'onboarding_failed_task_sync 交通費（%）: %', r.item_id, sqlerrm;
    end;
  end loop;

  -- ③ 所属店舗がスマレジに登録されていない（従業員の作成から 30 分たっても、同期の記録が無い）
  for r in
    select w.user_id, w.contract_id
      from onboarding_workflows w
      join onboarding_items s on s.workflow_id = w.id and s.item_key = 'smaregi_staff' and s.state = 'completed' and s.completed_at < now() - interval '30 minutes'
     where w.status = 'registering' and w.created_at >= v_since and w.contract_id is not null
       and exists (select 1 from user_stores us where us.user_id = w.user_id)
       and not exists (select 1 from staff_store_sync y where y.user_id = w.user_id and y.contract_id = w.contract_id)
  loop
    begin
      if public.onboarding_manual_step('aff:' || r.user_id || ':' || r.contract_id, r.user_id, '入社登録の手入力', 'スマレジに手入力：所属店舗',
           '所属店舗がスマレジに登録されていません。管理システムの従業員ページの「スマレジに再同期」を押すか、スマレジで所属事業所を入れて、完了にしてください。') is not null then n := n + 1; end if;
    exception when others then raise warning 'onboarding_failed_task_sync 所属（%）: %', r.user_id, sqlerrm;
    end;
  end loop;

  -- ④ 入社手続きの項目ではない自動入力（年末調整・扶養・入社後の交通費や源泉の変更）が、失敗した・照合が合わない
  for r in
    select j.id, j.kind, j.user_id
      from ui_automation_jobs j
     where j.created_at >= v_since and not j.dry_run and j.user_id is not null
       and j.kind in ('smaregi_year_end', 'smaregi_dependents', 'smaregi_commute', 'smaregi_tax')
       and (j.status = 'failed' or (j.status = 'success' and j.verified = false))
       and not exists (select 1 from onboarding_items i join onboarding_workflows w on w.id = i.workflow_id
                        where w.id = j.workflow_id and w.status = 'registering' and i.item_key = j.item_key)
  loop
    begin
      if public.onboarding_manual_step('job:' || r.id, r.user_id, 'スマレジ手入力',
           'スマレジに手入力：' || case r.kind when 'smaregi_year_end' then '年末調整' when 'smaregi_dependents' then '扶養家族' when 'smaregi_commute' then '交通費' else '源泉所得税' end,
           c_retry) is not null then n := n + 1; end if;
    exception when others then raise warning 'onboarding_failed_task_sync 自動入力（%）: %', r.id, sqlerrm;
    end;
  end loop;

  -- あとから自動でできたら、工程も完了にする
  update hq_task_steps s set completed_at = now()
    from onboarding_items i
   where i.hq_task_step_id = s.id and i.state = 'completed' and s.completed_at is null and s.title like 'スマレジに手入力：%';
  update hq_task_steps s set completed_at = now()
    from onboarding_manual_task_links k
   where k.step_id = s.id and s.completed_at is null
     and ((k.key like 'aff:%' and exists (select 1 from staff_store_sync y where 'aff:' || y.user_id || ':' || y.contract_id = k.key))
       or (k.key like 'commute:%' and exists (select 1 from onboarding_items i where 'commute:' || i.id = k.key and i.state = 'completed')));
  return jsonb_build_object('ok', true, 'steps', n);
end $function$;
revoke all on function public.onboarding_failed_task_sync() from public, anon, authenticated;

-- 移籍・兼務や所属の同期から呼ばれる「所属事業所を確認」の工程: 入社の手続き中なのにタスクが無いときは、手入力のタスクを作る
do $do$
declare d text; v_old text := 'if v_task.id is null then return null; end if;';
  v_new text := E'if v_task.id is null then\n    /*manual-1201*/ if not exists (select 1 from onboarding_workflows w where w.user_id = p_user and w.status = ''registering'' and w.created_at > now() - interval ''30 days'') then return null; end if;\n    v_manual := public.onboarding_manual_task(p_user, ''入社登録の手入力'');\n    select * into v_task from hq_tasks where id = v_manual;\n    if v_task.id is null then return null; end if;\n  end if;';
  v_d_old text := 'v_name text; v_task hq_tasks%rowtype;'; v_d_new text := 'v_manual uuid; v_name text; v_task hq_tasks%rowtype;';
  v_t_old text := 'where title = ''入社登録（'' || v_name || ''さん）'' and deleted_at'; v_t_new text := 'where title in (''入社登録（'' || v_name || ''さん）'', ''入社登録の手入力（'' || v_name || ''さん）'') and deleted_at';
begin
  d := pg_get_functiondef('public.hq_add_onboarding_affiliation_step(uuid,text)'::regprocedure);
  if position('/*manual-1201*/' in d) > 0 then return; end if;
  if position(v_old in d) = 0 or position(v_t_old in d) = 0 or position(v_d_old in d) = 0 then raise exception '書き換える場所が見つかりません'; end if;
  execute replace(replace(replace(d, v_old, v_new), v_t_old, v_t_new), v_d_old, v_d_new);
end $do$;

commit;
