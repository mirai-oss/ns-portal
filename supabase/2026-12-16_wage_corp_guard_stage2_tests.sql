-- 第2段階の試験（取り消す前提）: 適用の中身を1つの取引の中で実行し、試験し、戻しも実行して前と同じかを比べ、最後に必ず例外で止めて全部取り消す。
-- 結果は赤い文章（S1〜S24 と R1〜R5 がすべて OK なら合格）。赤い文章が出るのが正常です。本番には何も残りません。
begin;

-- 0. 適用前の確認（足りないものがあれば、何も変えずに止まる）／すでに適用済みなら止まる
do $$
begin
  if to_regprocedure('public.payroll_corp_gate(uuid, uuid)') is null then raise exception '担当Dの会社の確認（payroll_corp_gate）が見つかりません。適用しません'; end if;
  if to_regprocedure('public.corp_wage_guard(uuid, uuid)') is null or to_regprocedure('public.corp_wage_target(text, uuid, date)') is null
     or to_regprocedure('public.corp_user_main(uuid, date)') is null or to_regprocedure('public.corp_log_if_ok(jsonb, text, uuid, text, text, jsonb)') is null then
    raise exception '第1段階の内部の関数が見つかりません。適用しません'; end if;
  if to_regclass('public.corp_stage2_snapshot') is not null or to_regprocedure('public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean)') is not null then
    raise exception 'すでに適用済みです。何も変えていません'; end if;
end $$;

-- 0-2. 元の関数の「実行できる人」と「中身の指紋」を控える（戻すとき・試験で、前と同じかを比べるため）。この表はだれにも見せない
create table public.corp_stage2_snapshot (
  fn text primary key, args text not null, acl_roles text[] not null, src_md5 text not null, taken_at timestamptz not null default now());
alter table public.corp_stage2_snapshot enable row level security;
revoke all on table public.corp_stage2_snapshot from public, anon, authenticated;
comment on table public.corp_stage2_snapshot is '賃金の入口 第2段階の適用前の控え（実行権と中身の指紋のみ。個人情報なし）。戻すときに使う';
insert into public.corp_stage2_snapshot(fn, args, acl_roles, src_md5)
  select 'onboarding_wage_submit', 'uuid, jsonb, uuid, text, boolean', coalesce((select array_agg(g order by g) from (select distinct case when a.grantee = 0 then 'public' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = to_regprocedure('public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean)')), acldefault('f', (select p3.proowner from pg_proc p3 where p3.oid = to_regprocedure('public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean)'))))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE') s where g in ('public','anon','authenticated','service_role')), '{}'), md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean)');
insert into public.corp_stage2_snapshot(fn, args, acl_roles, src_md5)
  select 'onboarding_wage_decide', 'uuid, boolean, text, uuid, text', coalesce((select array_agg(g order by g) from (select distinct case when a.grantee = 0 then 'public' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = to_regprocedure('public.onboarding_wage_decide(uuid, boolean, text, uuid, text)')), acldefault('f', (select p3.proowner from pg_proc p3 where p3.oid = to_regprocedure('public.onboarding_wage_decide(uuid, boolean, text, uuid, text)'))))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE') s where g in ('public','anon','authenticated','service_role')), '{}'), md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.onboarding_wage_decide(uuid, boolean, text, uuid, text)');
insert into public.corp_stage2_snapshot(fn, args, acl_roles, src_md5)
  select 'hr_approval_act', 'uuid, text, text, uuid, jsonb', coalesce((select array_agg(g order by g) from (select distinct case when a.grantee = 0 then 'public' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = to_regprocedure('public.hr_approval_act(uuid, text, text, uuid, jsonb)')), acldefault('f', (select p3.proowner from pg_proc p3 where p3.oid = to_regprocedure('public.hr_approval_act(uuid, text, text, uuid, jsonb)'))))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE') s where g in ('public','anon','authenticated','service_role')), '{}'), md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.hr_approval_act(uuid, text, text, uuid, jsonb)');
insert into public.corp_stage2_snapshot(fn, args, acl_roles, src_md5)
  select 'review_profile_change_request', 'uuid, boolean, text', coalesce((select array_agg(g order by g) from (select distinct case when a.grantee = 0 then 'public' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = to_regprocedure('public.review_profile_change_request(uuid, boolean, text)')), acldefault('f', (select p3.proowner from pg_proc p3 where p3.oid = to_regprocedure('public.review_profile_change_request(uuid, boolean, text)'))))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE') s where g in ('public','anon','authenticated','service_role')), '{}'), md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.review_profile_change_request(uuid, boolean, text)');
do $$ begin
  if (select count(*) from public.corp_stage2_snapshot) <> 4 then raise exception '元の関数の控えが4つそろいません。全体を元に戻します'; end if;
end $$;

-- 1. 内部の小さな関数（だれにも実行権を与えない）
-- 1-1 操作した人が、その会社を扱えるか（画面=本人／サーバー経由=渡された操作者）。決まらない・扱えないは止める
create or replace function public.corp_guard_actor(p_actor uuid, p_target uuid)
returns void language plpgsql stable security definer set search_path = public as $$
declare v uuid;
begin
  if p_target is null then raise exception '賃金の会社を決められません'; end if;
  -- 会社の確認は、担当Dの payroll_corp_gate に一本化（ログイン中=本人／サーバー経由=渡された操作者のみ有効／どちらでもない=認証エラー）
  v := public.payroll_corp_gate(p_target, p_actor);
  -- payroll_corp_gate は、サーバーの自動処理で操作者なしのとき空を返して通す。賃金では通さない
  if v is null then raise exception '操作者が特定できません'; end if;
end $$;

-- 1-2 賃金の行（jsonb の配列）の契約の会社。行に契約が無ければ p_default を使う。会社が混ざる・決まらないは止める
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
    raise exception '賃金・口座の申請は、会社を選んで行う画面（申請の画面、または日報システムの賃金・口座の変更申請）から処理してください';
  end if;
  perform public.review_profile_change_request_core(p_request_id, p_approve, p_reason);
end $$;

-- 5. 実行権: 内部=だれにも／_core=だれにも／見張り=元の関数と同じ（控えのとおり）／新しい窓口 hr_approval_act_c=ログイン済みの人だけ
revoke all on function public.corp_guard_actor(uuid, uuid), public.corp_rows_target(jsonb, text), public.corp_approval_target(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean), public.onboarding_wage_decide_core(uuid, boolean, text, uuid, text),
  public.hr_approval_act_core(uuid, text, text, uuid, jsonb), public.review_profile_change_request_core(uuid, boolean, text)
  from public, anon, authenticated, service_role;
revoke all on function public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb) to authenticated;
do $$
declare r record; rl text;
begin
  for r in select s.fn, s.args, s.acl_roles from public.corp_stage2_snapshot s loop
    execute format('revoke all on function public.%I(%s) from public, anon, authenticated, service_role', r.fn, r.args);
    foreach rl in array r.acl_roles loop
      continue when rl in ('public', 'anon');   -- 2026-12-16 意図した変更: 元の review_profile_change_request だけ PUBLIC・anon にも実行権があった。付け直さない（ログイン済みとサーバーだけ）
      execute format('grant execute on function public.%I(%s) to %s', r.fn, r.args, rl);
    end loop;
  end loop;
end $$;

-- 5-2. 目印（あとで古いSQLが上書きしないように）
comment on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean) is '入口。本体は onboarding_wage_submit_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.onboarding_wage_decide(uuid, boolean, text, uuid, text) is '入口。本体は onboarding_wage_decide_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.hr_approval_act(uuid, text, text, uuid, jsonb) is '入口。本体は hr_approval_act_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb) is '会社つきの入口。本体は hr_approval_act_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.review_profile_change_request(uuid, boolean, text) is '入口。本体は review_profile_change_request_core。賃金・口座は通さない。2026-12-16 意図した変更: PUBLIC・anon の実行権は外した（ログイン済みとサーバーだけ）。古い SQL で上書きすると会社の確認が消える';

-- 6. 守りの確認
do $$
declare r record; n int := 0;
begin
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('corp_guard_actor','corp_rows_target','corp_approval_target',
              'onboarding_wage_submit_core','onboarding_wage_decide_core','hr_approval_act_core','review_profile_change_request_core') loop
    n := n + 1;
    if has_function_privilege('anon', r.oid, 'execute') or has_function_privilege('authenticated', r.oid, 'execute')
       or has_function_privilege('service_role', r.oid, 'execute') then raise exception '内部の関数 % にだれかの実行権があります。全体を元に戻します', r.proname; end if;
  end loop;
  if has_table_privilege('anon', 'public.corp_stage2_snapshot', 'select') or has_table_privilege('authenticated', 'public.corp_stage2_snapshot', 'select') then
    raise exception '控えの表をだれかが読めます。全体を元に戻します'; end if;
  if n <> 7 then raise exception '内部の関数が7つそろっていません。全体を元に戻します'; end if;
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('onboarding_wage_submit','onboarding_wage_decide','hr_approval_act','hr_approval_act_c','review_profile_change_request') loop
    if has_function_privilege('anon', r.oid, 'execute') or not has_function_privilege('authenticated', r.oid, 'execute') then
      raise exception '窓口・見張り % の実行権が想定と違います。全体を元に戻します', r.proname; end if;
  end loop;
end $$;

-- 試験の前に、適用前の控えのコピーを取る（戻しのあとに「前と同じか」を比べるため）
create temp table corp_stage2_snap_copy on commit drop as select * from public.corp_stage2_snapshot;

do $$
declare v_ceo uuid; v_ca text; v_cb text; v_a uuid; v_b uuid; v_res text := ''; v_ok boolean; v_m text; v_r uuid;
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
  v_ok := corp_rows_target(jsonb_build_array(jsonb_build_object('wage', 1)), v_cb) = v_b;
  v_res := v_res || 'S2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_rows_target(jsonb_build_array(jsonb_build_object('contract_id', v_ca), jsonb_build_object('contract_id', v_cb)), null); exception when others then v_ok := sqlerrm like '%混ざっています%'; end;
  v_res := v_res || 'S3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_rows_target(jsonb_build_array(jsonb_build_object('contract_id', '__none__')), null); exception when others then v_ok := sqlerrm like '%決められません%'; end;
  v_res := v_res || 'S4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_rows_target('[]'::jsonb, v_ca); exception when others then v_ok := sqlerrm like '%賃金の行がありません%'; end;
  v_res := v_res || 'S5=' || case when v_ok then 'OK' else 'NG' end || ' ';

  -- ログイン中（社長）: 扱える会社は通る／会社が空は止まる
  v_ok := true; begin perform corp_guard_actor(null, v_b); exception when others then v_ok := false; end;
  v_res := v_res || 'S6=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_guard_actor(v_ceo, null); exception when others then v_ok := sqlerrm like '%決められません%'; end;
  v_res := v_res || 'S7=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- ログイン中は、渡された操作者を信じない（本人で確認する）: 会社を持たない別人を渡しても、本人（社長）の権限で通る
  v_ok := true; begin perform corp_guard_actor(gen_random_uuid(), v_b); exception when others then v_ok := false; end;
  v_res := v_res || 'S8=' || case when v_ok then 'OK' else 'NG' end || ' ';

  -- サーバー経由（ログインなし・サーバーの権限）
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  v_ok := false; begin perform corp_guard_actor(null, v_b); exception when others then v_ok := sqlerrm like '%操作者が特定できません%'; end;       -- サーバー＋操作者なし＝止まる
  v_res := v_res || 'S9=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := true; begin perform corp_guard_actor(v_ceo, v_b); exception when others then v_ok := false; end;                                      -- サーバー＋扱える操作者＝通る
  v_res := v_res || 'S10=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_guard_actor(gen_random_uuid(), v_b); exception when others then v_ok := sqlerrm like '%扱えません%'; end;    -- サーバー＋会社を持たない操作者＝止まる
  v_res := v_res || 'S11=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_guard_actor(v_ceo, null); exception when others then v_ok := sqlerrm like '%決められません%'; end;          -- サーバー＋会社が空＝止まる
  v_res := v_res || 'S12=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- サーバーでもログインでもない呼び出しで、操作者だけ渡す＝止まる
  perform set_config('request.jwt.claims', '', true);
  v_ok := false; begin perform corp_guard_actor(v_ceo, v_b); exception when others then v_ok := sqlerrm like '%認証が必要です%'; end;
  v_res := v_res || 'S13=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform onboarding_wage_submit(gen_random_uuid(), jsonb_build_array(jsonb_build_object('contract_id', v_ca)), v_ceo, null, false); exception when others then v_ok := sqlerrm like '%認証が必要です%'; end;
  v_res := v_res || 'S14=' || case when v_ok then 'OK' else 'NG' end || ' ';

  -- 社長のログインに戻す
  perform set_config('request.jwt.claim.sub', v_ceo::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_ceo::text, 'role', 'authenticated')::text, true);
  -- 古い承認: 賃金・口座の申請は通さない（実在の申請が無くても、見張りの文面では止まらず元の関数へ進む＝別の文面になる）
  -- 古い承認: 実在する賃金・口座の申請（読むだけ・書き換わらない。見張りが最初に止める）で確かめる。見本の行が無ければ、理由つきで NG にする
  select id into v_r from profile_change_requests where field in ('wage', 'bank_account') order by requested_at limit 1;
  if v_r is null then v_ok := false; v_m := '見本の申請が見つかりません';
  else v_ok := false; begin perform review_profile_change_request(v_r, true, null); exception when others then v_m := sqlerrm; v_ok := v_m like '%会社を選んで行う画面%'; end;
  end if;
  v_res := v_res || 'S15=' || case when v_ok then 'OK' else 'NG(' || left(coalesce(v_m, '止まらなかった'), 60) || ')' end || ' ';
  -- 共通の承認・入社時の賃金: 存在しないものは止まる
  v_ok := false; begin perform hr_approval_act(gen_random_uuid(), 'approve', null, null, '{}'::jsonb); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S16=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform hr_approval_act_c(v_a, gen_random_uuid(), 'approve', null, null, '{}'::jsonb); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S17=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform onboarding_wage_submit(gen_random_uuid(), jsonb_build_array(jsonb_build_object('contract_id', v_ca)), null, null, false); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S18=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform onboarding_wage_decide(gen_random_uuid(), true, null, null, null); exception when others then v_ok := sqlerrm like '%見つかりません%'; end;
  v_res := v_res || 'S19=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- _core と内部の関数は、ログイン済みの人から呼べない／新しい窓口はログイン済みだけ・anon不可
  v_ok := not has_function_privilege('authenticated', 'public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean)', 'execute')
      and not has_function_privilege('authenticated', 'public.hr_approval_act_core(uuid, text, text, uuid, jsonb)', 'execute')
      and not has_function_privilege('authenticated', 'public.corp_guard_actor(uuid, uuid)', 'execute');
  v_res := v_res || 'S20=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := has_function_privilege('authenticated', 'public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb)', 'execute')
      and not has_function_privilege('anon', 'public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb)', 'execute')
      and not has_function_privilege('service_role', 'public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb)', 'execute');
  v_res := v_res || 'S21=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 見張りの実行権が、適用前の控え（元の関数）と同じ
  v_ok := not exists (select 1 from corp_stage2_snap_copy c where ((select coalesce((select array_agg(g order by g) from (select distinct case when a.grantee = 0 then 'public' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = to_regprocedure(format('public.%I(%s)', c.fn, c.args))), acldefault('f', (select p3.proowner from pg_proc p3 where p3.oid = to_regprocedure(format('public.%I(%s)', c.fn, c.args)))))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE') s where g in ('authenticated','service_role')),'{}'))) is distinct from array(select x from unnest(c.acl_roles) x where x in ('authenticated', 'service_role') order by x));
  v_res := v_res || 'S22=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 目印（COMMENT）が付いている
  v_ok := (select count(*) from pg_proc p where p.oid in (to_regprocedure('public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean)'), to_regprocedure('public.hr_approval_act(uuid, text, text, uuid, jsonb)'),
           to_regprocedure('public.review_profile_change_request(uuid, boolean, text)')) and obj_description(p.oid, 'pg_proc') like '入口。本体は%') = 3;
  v_res := v_res || 'S23=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- 匿名（ログインなし）と PUBLIC は、見張り・窓口のどれも呼べない（review_profile_change_request の PUBLIC・anon は意図して外した）
  v_ok := not exists (select 1 from pg_proc p where p.oid in (to_regprocedure('public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean)'), to_regprocedure('public.onboarding_wage_decide(uuid, boolean, text, uuid, text)'),
           to_regprocedure('public.hr_approval_act(uuid, text, text, uuid, jsonb)'), to_regprocedure('public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb)'), to_regprocedure('public.review_profile_change_request(uuid, boolean, text)'))
           and has_function_privilege('anon', p.oid, 'execute'));
  v_res := v_res || 'S24=' || case when v_ok then 'OK' else 'NG' end || ' ';
  perform set_config('app.stage2_res', v_res, true);
end $$;

-- 戻し（そのまま実行して、前と同じに戻るかを確かめる）
-- 戻し 0. 控えがなければ戻せない（適用していない）
do $$ begin
  if to_regclass('public.corp_stage2_snapshot') is null then raise exception '適用の控えがありません（第2段階は適用されていません）。何も変えていません'; end if;
end $$;

-- 戻し 1. 見張りと新しい窓口を消し、_core を元の名前に戻す
drop function if exists public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb);
drop function if exists public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean);
drop function if exists public.onboarding_wage_decide(uuid, boolean, text, uuid, text);
drop function if exists public.hr_approval_act(uuid, text, text, uuid, jsonb);
drop function if exists public.review_profile_change_request(uuid, boolean, text);
alter function public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean) rename to onboarding_wage_submit;
alter function public.onboarding_wage_decide_core(uuid, boolean, text, uuid, text) rename to onboarding_wage_decide;
alter function public.hr_approval_act_core(uuid, text, text, uuid, jsonb) rename to hr_approval_act;
alter function public.review_profile_change_request_core(uuid, boolean, text) rename to review_profile_change_request;

-- 戻し 2. 実行権を控えのとおりに戻し、中身の指紋・実行権が前と同じかを確かめる（違えば全体を取り消す）
do $$
declare r record; rl text; v_md5 text; v_acl text[];
begin
  for r in select s.fn, s.args, s.acl_roles, s.src_md5 from public.corp_stage2_snapshot s loop
    execute format('revoke all on function public.%I(%s) from public, anon, authenticated, service_role', r.fn, r.args);
    foreach rl in array r.acl_roles loop
      continue when rl in ('public', 'anon');   -- 控えには PUBLIC・anon も残っているが、開け直さない（意図した変更）
      execute format('grant execute on function public.%I(%s) to %s', r.fn, r.args, rl);
    end loop;
    select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure(format('public.%I(%s)', r.fn, r.args));
    if v_md5 is distinct from r.src_md5 then raise exception '% の中身が前と違います。戻しを取り消します', r.fn; end if;
    execute 'select coalesce(' || '(select array_agg(g order by g) from (select distinct case when a.grantee = 0 then ''public'' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = $1), acldefault(''f'', (select p3.proowner from pg_proc p3 where p3.oid = $1)))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = ''EXECUTE'') s where g in (''authenticated'',''service_role''))' || ', ''{}'')' into v_acl using to_regprocedure(format('public.%I(%s)', r.fn, r.args));
    if v_acl is distinct from array(select x from unnest(r.acl_roles) x where x in ('authenticated', 'service_role') order by x) then raise exception '% の実行権が前と違います（PUBLIC・anon を除く）。戻しを取り消します', r.fn; end if;
  end loop;
end $$;
comment on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean) is null;
comment on function public.onboarding_wage_decide(uuid, boolean, text, uuid, text) is null;
comment on function public.hr_approval_act(uuid, text, text, uuid, jsonb) is null;
comment on function public.review_profile_change_request(uuid, boolean, text) is null;

-- 戻し 3. 内部の関数と控えの表を消す
drop function if exists public.corp_approval_target(uuid);
drop function if exists public.corp_rows_target(jsonb, text);
drop function if exists public.corp_guard_actor(uuid, uuid);
drop table public.corp_stage2_snapshot;

-- 戻したあとの確認: 実行権・中身の指紋が、適用前と同じか／見張りが消えているか
do $$
declare v_res text := current_setting('app.stage2_res', true); v_ok boolean;
begin
  v_ok := not exists (select 1 from corp_stage2_snap_copy c
                       where (select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure(format('public.%I(%s)', c.fn, c.args))) is distinct from c.src_md5);
  v_res := v_res || 'R1=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := not exists (select 1 from corp_stage2_snap_copy c where ((select coalesce((select array_agg(g order by g) from (select distinct case when a.grantee = 0 then 'public' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = to_regprocedure(format('public.%I(%s)', c.fn, c.args))), acldefault('f', (select p3.proowner from pg_proc p3 where p3.oid = to_regprocedure(format('public.%I(%s)', c.fn, c.args)))))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = 'EXECUTE') s where g in ('authenticated','service_role')),'{}'))) is distinct from array(select x from unnest(c.acl_roles) x where x in ('authenticated', 'service_role') order by x));
  v_res := v_res || 'R2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := to_regprocedure('public.corp_guard_actor(uuid, uuid)') is null and to_regprocedure('public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb)') is null
      and to_regprocedure('public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean)') is null and to_regclass('public.corp_stage2_snapshot') is null;
  v_res := v_res || 'R3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := (select count(*) from pg_proc p where p.oid in (to_regprocedure('public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean)'), to_regprocedure('public.onboarding_wage_decide(uuid, boolean, text, uuid, text)'),
           to_regprocedure('public.hr_approval_act(uuid, text, text, uuid, jsonb)'), to_regprocedure('public.review_profile_change_request(uuid, boolean, text)')) and obj_description(p.oid, 'pg_proc') is null) = 4;
  v_res := v_res || 'R4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := not exists (select 1 from corp_stage2_snap_copy c where has_function_privilege('anon', to_regprocedure(format('public.%I(%s)', c.fn, c.args)), 'execute'));
  v_res := v_res || 'R5=' || case when v_ok then 'OK' else 'NG' end || ' ';
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S24 と R1〜R5 がすべて OK なら合格）: %', v_res;
end $$;
