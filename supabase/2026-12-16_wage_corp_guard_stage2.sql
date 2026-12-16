-- =============================================================
-- 賃金の入口の残り（24番① 担当B・第2段階）  2026-12-16
--   設計: docs/設計_賃金の入口の残り_入社時の賃金と共通承認と古い承認_担当B_2026-12-16.md
-- やること: 画面1〜3の窓口をすり抜ける道を、サーバー側で閉じる。会社の確認は担当Dの payroll_corp_gate に一本化。
--   ・入社時の賃金（onboarding_wage_submit / decide）／共通の承認（hr_approval_act ＋ 会社つき hr_approval_act_c）／古い承認（賃金・口座は通さない）
-- 方法: 今の関数を _core に改名し、同じ名前・同じ引数の見張りを置く（本番の関数の中身は変えない）。実行権は元の関数と同じ。
-- 実データ（氏名・ID・金額）は書かない。戻し=…_stage2_ROLLBACK.sql ／ 試験=…_stage2_tests.sql（取り消す前提）
-- =============================================================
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
      execute format('grant execute on function public.%I(%s) to %s', r.fn, r.args, rl);
    end loop;
  end loop;
end $$;

-- 5-2. 目印（あとで古いSQLが上書きしないように）
comment on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean) is '入口。本体は onboarding_wage_submit_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.onboarding_wage_decide(uuid, boolean, text, uuid, text) is '入口。本体は onboarding_wage_decide_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.hr_approval_act(uuid, text, text, uuid, jsonb) is '入口。本体は hr_approval_act_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb) is '会社つきの入口。本体は hr_approval_act_core。古い SQL で上書きすると会社の確認が消える';
comment on function public.review_profile_change_request(uuid, boolean, text) is '入口。本体は review_profile_change_request_core。賃金・口座は通さない。古い SQL で上書きすると会社の確認が消える';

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
  if has_table_privilege('anon', 'public.corp_stage2_snapshot', 'select') or has_table_privilege('authenticated', 'public.corp_stage2_snapshot', 'select') then
    raise exception '控えの表をだれかが読めます。全体を元に戻します'; end if;
  if n <> 7 then raise exception '内部の関数が7つそろっていません。全体を元に戻します'; end if;
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('onboarding_wage_submit','onboarding_wage_decide','hr_approval_act','hr_approval_act_c','review_profile_change_request') loop
    if has_function_privilege('anon', r.oid, 'execute') or not has_function_privilege('authenticated', r.oid, 'execute') then
      raise exception '窓口・見張り % の実行権が想定と違います。全体を元に戻します', r.proname; end if;
  end loop;
end $$;

commit;
