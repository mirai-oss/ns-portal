-- 賃金コピー失敗の本部タスクの試験（取り消す前提）: 関数を作り、試験し、最後に必ず例外で止めて全部取り消す。赤い文章の S1〜S9 がすべて OK なら合格（赤い文章が出るのが正常です）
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

do $$
declare v_ceo uuid; v_user uuid; v_c text; v_corp uuid; v_corpname text; v_s1 uuid; v_s2 uuid; v_s3 uuid; v_res text := ''; v_ok boolean; v_n int; v_other uuid;
begin
  select id into v_ceo from users where role = 'CEO' and is_active;
  if v_ceo is null then raise exception '試験できません（有効な社長が見つかりません）'; end if;
  perform set_config('request.jwt.claim.sub', v_ceo::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_ceo::text, 'role', 'authenticated')::text, true);
  select contract_id, corporation_id into v_c, v_corp from smaregi_contracts where is_active order by contract_id limit 1;
  select name into v_corpname from corporations where id = v_corp;
  select id into v_user from users where is_active and id <> v_ceo order by id limit 1;
  v_s1 := hq_add_wage_copy_task(v_user, v_c, '移行先に賃金設定が既にあります 300000円');
  v_res := v_res || 'S1=' || case when v_s1 is not null then 'OK' else 'NG' end || ' ';
  v_s2 := hq_add_wage_copy_task(v_user, v_c, '2回目');                                    -- 同じ人・同じ契約＝新しく作らず同じ工程
  v_res := v_res || 'S2=' || case when v_s2 = v_s1 then 'OK' else 'NG' end || ' ';
  select count(*) into v_n from onboarding_manual_task_links where user_id = v_user and key = 'wage_copy:' || v_user::text || ':' || v_c;
  v_res := v_res || 'S3=' || case when v_n = 1 and (select count(*) from hq_task_steps where id = v_s1) = 1 then 'OK' else 'NG' end || ' ';
  v_ok := exists (select 1 from hq_task_steps st join hq_tasks t on t.id = st.task_id where st.id = v_s1 and t.corporation_id = v_corp and t.corp = v_corpname);      -- 会社＝移行先の契約の会社
  v_res := v_res || 'S4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := not exists (select 1 from hq_task_steps st join hq_tasks t on t.id = st.task_id where st.id = v_s1 and (coalesce(st.procedure_note, '') ~ '[0-9]{4,}' or coalesce(st.title, '') ~ '[0-9]{4,}' or t.title ~ '[0-9]{4,}' or t.description ~ '[0-9]{4,}'));
  v_res := v_res || 'S5=' || case when v_ok then 'OK' else 'NG' end || ' ';                -- 金額らしい数字が残っていない
  update hq_task_steps set completed_at = now() where id = v_s1;                            -- 完了したあとの失敗は、作り直す
  v_s3 := hq_add_wage_copy_task(v_user, v_c, '再度の失敗');
  v_res := v_res || 'S6=' || case when v_s3 is not null and v_s3 <> v_s1 then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform hq_add_wage_copy_task(v_user, '__none__', null); exception when others then v_ok := sqlerrm like '%決められません%'; end;
  v_res := v_res || 'S7=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 本部の役割でない人は呼べない
  select id into v_other from users where is_active and not is_master and role not in ('CEO', 'HQ') order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_other::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_other::text, 'role', 'authenticated')::text, true);
  v_ok := false; begin perform hq_add_wage_copy_task(v_user, v_c, null); exception when others then v_ok := sqlerrm like '%権限がありません%'; end;
  v_res := v_res || 'S8=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := not has_function_privilege('anon', 'public.hq_add_wage_copy_task(uuid, text, text)', 'execute');
  v_res := v_res || 'S9=' || case when v_ok then 'OK' else 'NG' end || ' ';
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S9 がすべて OK なら合格）: %', v_res;
end $$;
