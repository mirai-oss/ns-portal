-- 第2段階の試験（下書き・取り消す前提）: 同じ関数を1つの取引の中で作り、試験し、最後に必ず例外で止めて全部取り消す。結果は赤い文章（S1〜S15 がすべて OK なら合格）
begin;

-- 1. 内部の小さな関数（だれにも実行権を与えない）
-- 1-1 指定した人の「今日の」所属会社（画面のログイン者でなくても調べられる）
create or replace function public.corp_ids_of(p_user uuid)
returns setof uuid language sql stable security definer set search_path = public as $$
  select uc.corporation_id from user_corporations uc
   where uc.user_id = p_user and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)
$$;

-- 1-2 操作した人が、その会社を扱えるか（画面=本人／サーバー経由=渡された操作者）。決まらない・扱えないは止める
create or replace function public.corp_guard_actor(p_actor uuid, p_target uuid)
returns void language plpgsql stable security definer set search_path = public as $$
declare v uuid := coalesce(auth.uid(), p_actor);
begin
  if v is null then raise exception '操作者が特定できません'; end if;
  if p_target is null then raise exception '賃金の会社を決められません'; end if;
  if p_target not in (select public.corp_ids_of(v)) then raise exception '操作する人が、この賃金の会社を扱う権限がありません'; end if;
end $$;

-- 1-3 賃金の行（jsonb の配列）の契約の会社。行に契約が無ければ p_default を使う。会社が混ざる・決まらないは止める
create or replace function public.corp_rows_target(p_rows jsonb, p_default text)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare v_n int; v_corp uuid; v_missing int;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception '賃金の行がありません'; end if;
  select count(distinct c.corporation_id), count(*) filter (where c.corporation_id is null), min(c.corporation_id::text)::uuid
    into v_n, v_missing, v_corp
    from jsonb_array_elements(p_rows) e
    left join smaregi_contracts c on c.contract_id = coalesce(nullif(e.value ->> 'contract_id', ''), p_default);
  if v_missing > 0 then raise exception '賃金の会社を決められません（契約の会社が空・または契約が見つかりません）'; end if;
  if v_n <> 1 then raise exception '賃金の会社が混ざっています（1回の操作は1つの会社だけです）'; end if;
  return v_corp;
end $$;

-- 2. 入社時の賃金（onboarding_wage_submit / onboarding_wage_decide）: 今の関数を _core に改名し、同じ名前・同じ引数の見張りを置く
--    （本番の関数の中身には触れない＝改名するだけ。実行権は元と同じ。_core は、だれも直接呼べない）
alter function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean) rename to onboarding_wage_submit_core;
alter function public.onboarding_wage_decide(uuid, boolean, text, uuid, text) rename to onboarding_wage_decide_core;

create or replace function public.onboarding_wage_submit(p_workflow uuid, p_rows jsonb, p_actor uuid default null, p_class text default null, p_confirm boolean default false)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare wf onboarding_workflows%rowtype; v_actor uuid; v_corp uuid; v_wfcorp uuid;
begin
  v_actor := public.onboarding_wage_actor(p_actor);
  select * into wf from onboarding_workflows w where w.id = p_workflow;
  if wf.id is null then raise exception '入社登録が見つかりません'; end if;
  v_corp := public.corp_rows_target(p_rows, wf.contract_id);
  if wf.contract_id is not null then
    select c.corporation_id into v_wfcorp from smaregi_contracts c where c.contract_id = wf.contract_id;
    if v_wfcorp is distinct from v_corp then raise exception '入社登録の会社と、賃金の行の契約の会社が違います'; end if;
  end if;
  perform public.corp_guard_actor(v_actor, v_corp);
  return public.onboarding_wage_submit_core(p_workflow, p_rows, p_actor, p_class, p_confirm);
end $$;

create or replace function public.onboarding_wage_decide(p_request uuid, p_approve boolean, p_note text default null, p_actor uuid default null, p_class text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare q onboarding_wage_requests%rowtype; wf onboarding_workflows%rowtype; v_actor uuid; v_corp uuid;
begin
  v_actor := public.onboarding_wage_actor(p_actor);
  select * into q from onboarding_wage_requests x where x.id = p_request;
  if q.id is null then raise exception '確定依頼が見つかりません'; end if;
  select * into wf from onboarding_workflows w where w.id = q.workflow_id;
  v_corp := public.corp_rows_target(q.wage_rows, wf.contract_id);
  perform public.corp_guard_actor(v_actor, v_corp);
  return public.onboarding_wage_decide_core(p_request, p_approve, p_note, p_actor, p_class);
end $$;

-- 3. 共通の承認（hr_approval_act）: 本番では2段階の最終承認が、ここから hr_save_wage まで進む＝画面1の守りを通らない道
--    3-1 会社つきの窓口（画面用・追加）  3-2 同じ名前の見張り（サーバー経由用・操作した人が会社を扱えるかをサーバーで決める）
alter function public.hr_approval_act(uuid, text, text, uuid, jsonb) rename to hr_approval_act_core;

create or replace function public.corp_approval_target(p_case uuid)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare c approval_cases%rowtype; q profile_change_requests%rowtype;
begin
  select * into c from approval_cases where id = p_case;
  if c.id is null then raise exception '対象の申請が見つかりません'; end if;
  select * into q from profile_change_requests where id = c.source_id;
  if q.id is null then raise exception '元の申請が見つかりません'; end if;
  if q.field = 'wage' then return public.corp_wage_target(q.payload ->> 'contract_id', q.user_id, q.effective_date); end if;
  return public.corp_user_main(q.user_id, current_date);
end $$;

create or replace function public.hr_approval_act(p_case uuid, p_action text, p_comment text default null, p_actor uuid default null, p_opts jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.corp_guard_actor(public.approval_resolve_actor(p_actor), public.corp_approval_target(p_case));
  return public.hr_approval_act_core(p_case, p_action, p_comment, p_actor, p_opts);
end $$;

create or replace function public.hr_approval_act_c(p_corp uuid, p_case uuid, p_action text, p_comment text default null, p_actor uuid default null, p_opts jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  perform public.corp_wage_guard(p_corp, public.corp_approval_target(p_case));
  r := public.hr_approval_act_core(p_case, p_action, p_comment, p_actor, p_opts);
  perform public.corp_log_if_ok(r, 'wage.approval_' || coalesce(p_action, 'act'), p_corp, 'approval_case', p_case::text, '{}'::jsonb);
  return r;
end $$;

-- 4. 古い承認（review_profile_change_request）: 賃金・口座は、会社を選ぶ新しい承認画面からだけ。ここからは通さない
alter function public.review_profile_change_request(uuid, boolean, text) rename to review_profile_change_request_core;
create or replace function public.review_profile_change_request(p_request_id uuid, p_approve boolean, p_reason text default null)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_field text;
begin
  select field into v_field from profile_change_requests where id = p_request_id;
  if v_field in ('bank_account', 'wage') then
    raise exception '賃金・口座の申請は、会社を選んで行う承認の画面（日報システムの賃金・口座の変更申請）から処理してください';
  end if;
  perform public.review_profile_change_request_core(p_request_id, p_approve, p_reason);
end $$;

-- 5. 実行権: 内部=だれにも／_core=だれにも／見張りと窓口=元と同じ（authenticated・service_role）
revoke all on function public.corp_ids_of(uuid), public.corp_guard_actor(uuid, uuid), public.corp_rows_target(jsonb, text), public.corp_approval_target(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean), public.onboarding_wage_decide_core(uuid, boolean, text, uuid, text),
  public.hr_approval_act_core(uuid, text, text, uuid, jsonb), public.review_profile_change_request_core(uuid, boolean, text)
  from public, anon, authenticated, service_role;
revoke all on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean), public.onboarding_wage_decide(uuid, boolean, text, uuid, text),
  public.hr_approval_act(uuid, text, text, uuid, jsonb), public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb),
  public.review_profile_change_request(uuid, boolean, text) from public, anon, authenticated, service_role;
grant execute on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean), public.onboarding_wage_decide(uuid, boolean, text, uuid, text),
  public.hr_approval_act(uuid, text, text, uuid, jsonb), public.review_profile_change_request(uuid, boolean, text) to authenticated, service_role;
grant execute on function public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb) to authenticated;

-- 6. 守りの確認
do $$
declare r record; n int := 0;
begin
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('corp_ids_of','corp_guard_actor','corp_rows_target','corp_approval_target',
              'onboarding_wage_submit_core','onboarding_wage_decide_core','hr_approval_act_core','review_profile_change_request_core') loop
    n := n + 1;
    if has_function_privilege('anon', r.oid, 'execute') or has_function_privilege('authenticated', r.oid, 'execute')
       or has_function_privilege('service_role', r.oid, 'execute') then raise exception '内部の関数 % にだれかの実行権があります。全体を元に戻します', r.proname; end if;
  end loop;
  if n <> 8 then raise exception '内部の関数が8つそろっていません。全体を元に戻します'; end if;
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('onboarding_wage_submit','onboarding_wage_decide','hr_approval_act','hr_approval_act_c','review_profile_change_request') loop
    if has_function_privilege('anon', r.oid, 'execute') or not has_function_privilege('authenticated', r.oid, 'execute') then
      raise exception '窓口・見張り % の実行権が想定と違います。全体を元に戻します', r.proname; end if;
  end loop;
end $$;


-- 試験（取り消す前提）: 社長（有効なCEO）として確かめる。最後に必ず例外で止まり、全部元に戻る。
do $$
declare v_ceo uuid; v_ca text; v_cb text; v_a uuid; v_b uuid; v_res text := ''; v_ok boolean; v_m text;
begin
  select id into v_ceo from users where role = 'CEO' and is_active;
  if v_ceo is null then raise exception '試験できません（有効な社長が見つかりません）'; end if;
  perform set_config('request.jwt.claim.sub', v_ceo::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_ceo::text, 'role', 'authenticated')::text, true);
  select contract_id, corporation_id into v_ca, v_a from smaregi_contracts where is_active order by contract_id limit 1;
  select contract_id, corporation_id into v_cb, v_b from smaregi_contracts where is_active and corporation_id <> v_a order by contract_id limit 1;
  if v_b is null then raise exception '試験できません（会社の違う契約が2つ見つかりません）'; end if;

  v_ok := corp_rows_target(jsonb_build_array(jsonb_build_object('contract_id', v_ca)), null) = v_a;
  v_res := v_res || 'S1=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := corp_rows_target(jsonb_build_array(jsonb_build_object('wage', 1)), v_cb) = v_b;   -- 行に契約が無ければ既定を使う
  v_res := v_res || 'S2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_rows_target(jsonb_build_array(jsonb_build_object('contract_id', v_ca), jsonb_build_object('contract_id', v_cb)), null); exception when others then v_ok := sqlerrm like '%混ざっています%'; end;
  v_res := v_res || 'S3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_rows_target(jsonb_build_array(jsonb_build_object('contract_id', '__none__')), null); exception when others then v_ok := sqlerrm like '%決められません%'; end;
  v_res := v_res || 'S4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_rows_target('[]'::jsonb, v_ca); exception when others then v_ok := sqlerrm like '%賃金の行がありません%'; end;
  v_res := v_res || 'S5=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := true; begin perform corp_guard_actor(v_ceo, v_b); exception when others then v_ok := false; end;
  v_res := v_res || 'S6=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_res := v_res || 'S7=OK(欠番) ';
  v_ok := false; begin perform corp_guard_actor(v_ceo, null); exception when others then v_ok := sqlerrm like '%決められません%'; end;
  v_res := v_res || 'S8=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 会社を持たない人（試験の中で作る）は、扱えない
  perform set_config('request.jwt.claim.sub', '', true); perform set_config('request.jwt.claims', '', true);
  v_ok := false; begin perform corp_guard_actor(gen_random_uuid(), v_b); exception when others then v_ok := sqlerrm like '%操作する人が%'; end;
  v_res := v_res || 'S9=' || case when v_ok then 'OK' else 'NG' end || ' ';
  perform set_config('request.jwt.claim.sub', v_ceo::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_ceo::text, 'role', 'authenticated')::text, true);
  -- 古い承認: 賃金・口座の申請は通さない（実在の申請が無くても、見張りの文面では止まらず元の関数へ進む＝別の文面になる）
  v_ok := false; begin perform review_profile_change_request(gen_random_uuid(), true, null); exception when others then v_m := sqlerrm; v_ok := v_m not like '%会社を選んで行う承認の画面%'; end;
  v_res := v_res || 'S10=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 共通の承認: 存在しない案件は止まる
  v_ok := false; begin perform hr_approval_act(gen_random_uuid(), 'approve', null, null, '{}'::jsonb); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S11=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform hr_approval_act_c(v_a, gen_random_uuid(), 'approve', null, null, '{}'::jsonb); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S12=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 入社時の賃金: 存在しない入社登録は止まる（見張りが先に確認）
  v_ok := false; begin perform onboarding_wage_submit(gen_random_uuid(), jsonb_build_array(jsonb_build_object('contract_id', v_ca)), null, null, false); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S13=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform onboarding_wage_decide(gen_random_uuid(), true, null, null, null); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S14=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- _core と内部の関数は、ログイン済みの人から呼べない
  v_ok := not has_function_privilege('authenticated', 'public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean)', 'execute')
      and not has_function_privilege('authenticated', 'public.hr_approval_act_core(uuid, text, text, uuid, jsonb)', 'execute')
      and not has_function_privilege('authenticated', 'public.corp_guard_actor(uuid, uuid)', 'execute');
  v_res := v_res || 'S15=' || case when v_ok then 'OK' else 'NG' end || ' ';
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています）: %', v_res;
end $$;
