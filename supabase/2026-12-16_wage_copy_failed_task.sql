-- =============================================================
-- 賃金コピーの失敗 → 本部タスク（24番① 担当B・決定D）  2026-12-16
--   移籍・兼務・賃金コピーで、移行先に賃金が入らなかったとき「だけ」、本部タスクに工程を1つ作る（成功したときは何も作らない）。
--   ・同じ人・同じ契約で未完了の工程があれば、新しく作らず、それを返す（完了済みなら作り直す）
--   ・会社 = 移行先の契約の会社。氏名は本部タスクの題にだけ（既存の入社登録タスクと同じ）。金額は書かない
--   ・呼べる人: 本部・社長・マスター（その会社を扱える人）／サーバー。第2段階とは別。いつ適用してもよい（足すだけ）
--   戻し=…_wage_copy_failed_task_ROLLBACK.sql
-- =============================================================
begin;

create or replace function public.hq_add_wage_copy_task(p_user uuid, p_contract text, p_reason text default null)
returns uuid language plpgsql security definer set search_path = public as $function$
declare
  v_corp_id uuid; v_corp text; v_name text; v_title text; v_task uuid; v_step uuid; v_assignee uuid; v_key text;
  v_old uuid; v_old_done timestamptz; v_reason text; v_today date := (now() at time zone 'Asia/Tokyo')::date;
begin
  -- 呼べる人: 本部・社長・マスター（ログイン）／サーバー（service_role）。会社は、移行先の契約の会社
  if auth.uid() is not null and not exists (select 1 from users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO', 'HQ'))) then
    raise exception '権限がありません（本部・社長・マスターのみ）';
  end if;
  if p_user is null or coalesce(trim(p_contract), '') = '' then raise exception '人と移行先の契約が必要です'; end if;
  select c.corporation_id into v_corp_id from smaregi_contracts c where c.contract_id = p_contract;
  if v_corp_id is null then raise exception '移行先の契約の会社を決められません'; end if;
  perform public.payroll_corp_gate(v_corp_id);           -- ログイン中は、その会社を扱える人だけ（サーバー呼び出しは操作者なしで通る）
  select co.name into v_corp from corporations co where co.id = v_corp_id;
  select name into v_name from users where id = p_user;
  if v_name is null then return null; end if;
  v_key := 'wage_copy:' || p_user::text || ':' || p_contract;
  -- 同じ人・同じ契約で、まだ終わっていない工程があれば、それを返す（二重に作らない）。終わっている・消えているときは作り直す
  select l.step_id into v_old from onboarding_manual_task_links l where l.key = v_key;
  if found then
    select st.completed_at into v_old_done from hq_task_steps st where st.id = v_old;
    if v_old is not null and found and v_old_done is null then return v_old; end if;
    delete from onboarding_manual_task_links where key = v_key;
  end if;
  v_reason := left(regexp_replace(coalesce(p_reason, ''), '[0-9０-９,，]{4,}', '…', 'g'), 120);   -- 金額らしい長い数字は書かない
  v_title := '賃金コピーの確認（' || v_name || 'さん・' || v_corp || '）';
  select t.id into v_task from hq_tasks t
   where t.deleted_at is null and t.status <> 'done' and t.title = v_title and t.corporation_id = v_corp_id order by t.created_at desc limit 1;
  if v_task is null then
    insert into hq_tasks (title, corp, corporation_id, freq, target_date, due_date, notes, description, visibility, created_by, related_user_id)
    values (v_title, v_corp, v_corp_id, 'once', v_today, v_today + 1, '', '賃金のコピーが自動でできなかった項目だけを載せています（金額は書きません）。', 'all', null, p_user)
    returning id into v_task;
    insert into hq_task_activity(task_id, actor_id, kind, detail) values (v_task, auth.uid(), 'create', '賃金のコピーが自動でできなかったため自動作成');
  end if;
  select st.assignee_id into v_assignee from hq_task_steps st join hq_tasks t on t.id = st.task_id join users u on u.id = st.assignee_id
   where t.title like '入社登録%' and u.is_active order by st.created_at desc limit 1;
  insert into hq_task_steps(task_id, title, assignee_id, sort_order, kind, due_date, procedure_note)
  values (v_task, '賃金を移行先の契約に入れる（' || v_corp || '）', v_assignee, 10, 'step', v_today + 1,
          '日報の「従業員」→ その人の賃金の欄で、移行先の契約の賃金を入れてください（金額はここには書きません）。'
          || case when v_reason <> '' then E'\n理由: ' || v_reason else '' end)
  returning id into v_step;
  insert into onboarding_manual_task_links(key, user_id, step_id) values (v_key, p_user, v_step);
  return v_step;
end $function$;
revoke all on function public.hq_add_wage_copy_task(uuid, text, text) from public, anon;
grant execute on function public.hq_add_wage_copy_task(uuid, text, text) to authenticated, service_role;
comment on function public.hq_add_wage_copy_task(uuid, text, text) is '賃金コピーが失敗したときだけ、本部タスクに工程を1つ作る（同じ人・同じ契約は1つ）。会社=移行先の契約の会社。金額は書かない';

commit;
