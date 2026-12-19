-- 【下書き】賃金変更の止まる法人を契約の法人で決める試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）。S1〜S8（S8はA〜D）と R1 がすべて OK なら合格。I は参考。
create temp table _st(k text primary key, v text) on commit drop;
do $t$ begin
  insert into _st select n, md5(pg_get_functiondef((select oid from pg_proc where proname = n and pronamespace = 'public'::regnamespace))) from unnest(array['hr_pay_change_request','hr_pay_change_review','approval_finalize_wage','approval_close_info','hr_approval_act_core','approval_case_json']) n;
  insert into _st select 'acl_'||n, (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = n and pronamespace = 'public'::regnamespace)) from unnest(array['hr_pay_change_request','hr_pay_change_review','approval_finalize_wage','approval_close_info','hr_approval_act_core','approval_case_json']) n;
  insert into _st values ('contracts', (select count(*)::text from smaregi_contracts)), ('net0', (select count(*)::text from net.http_request_queue)), ('pfg', (select tgenabled::text from pg_trigger where tgname = 'payroll_finalized_wage_guard'));
end $t$;
do $g$
begin
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_case_json' and pronamespace = 'public'::regnamespace))) <> '3eb3b2478a99b66c0ed46f4dbcdc714c' then raise exception '前提が違います: approval_case_json の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace))) <> 'b5ef92aad6b90f1c7f54775df11d95fb' then raise exception '前提が違います: approval_close_info の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_finalize_wage' and pronamespace = 'public'::regnamespace))) <> '26ae52f61ef99e713feabe425ff614f4' then raise exception '前提が違います: approval_finalize_wage の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_approval_act_core' and pronamespace = 'public'::regnamespace))) <> 'da8907c387c30b549dfc457fa96a9bd6' then raise exception '前提が違います: hr_approval_act_core の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_request' and pronamespace = 'public'::regnamespace))) <> 'fa11e5fe96b26359d53d6599ce17862d' then raise exception '前提が違います: hr_pay_change_request の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_review' and pronamespace = 'public'::regnamespace))) <> 'c654c3bed4b2e28cde4f315516c65d0a' then raise exception '前提が違います: hr_pay_change_review の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if exists (select 1 from pg_proc where proname = 'wage_block_corp' and pronamespace = 'public'::regnamespace) then raise exception '前提が違います: wage_block_corp がすでにあります'; end if;
  if (select count(*) from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace) <> 1 then raise exception '前提が違います: approval_close_info が1つではありません'; end if;
end $g$;
create or replace function public.wage_block_corp(p_user uuid, p_contract_id text)
 returns uuid language sql stable security definer set search_path to 'public' as $f$
  -- 賃金変更が「給与の確定済み」で止まるかを決める法人: その契約（スマレジ）の法人。契約に法人が無い・契約が見つからないときは、これまでどおり本人の主な所属店の法人。
  select coalesce(
    (select sc.corporation_id from public.smaregi_contracts sc where sc.contract_id = p_contract_id),
    (select s.corporation_id from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1))
$f$;
revoke all on function public.wage_block_corp(uuid, text) from public, anon, authenticated;
drop function public.approval_close_info(uuid, date, integer, date);
CREATE OR REPLACE FUNCTION public.approval_close_info(p_user uuid, p_effective date, p_warn_days integer DEFAULT 7, p_today date DEFAULT ((now() AT TIME ZONE 'Asia/Tokyo'::text))::date, p_contract text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_close date; v_ym text; v_corp uuid; v_state text; v_days int;
begin
  if p_effective is null then return jsonb_build_object('state', 'none'); end if;
  v_close := (date_trunc('month', p_effective) + interval '1 month' - interval '1 day')::date;
  v_ym := to_char(p_effective, 'YYYY-MM');
  v_corp := public.wage_block_corp(p_user, p_contract);
  v_days := v_close - p_today;
  v_state := case when exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then 'finalized'
                  when v_days < 0 then 'passed' when v_days <= coalesce(p_warn_days, 7) then 'soon' else 'ok' end;
  return jsonb_build_object('state', v_state, 'close_date', v_close, 'year_month', v_ym, 'days_left', v_days,
    'message', case v_state
      when 'finalized' then v_ym || ' 月分の給与は確定済みです（最終承認のときに止まります）'
      when 'passed' then v_ym || ' 月分の締め日（' || to_char(v_close, 'FMMM/FMDD') || '）を過ぎています。給与の確定までに最終承認されないと、変更前の賃金で計算されます'
      when 'soon' then v_ym || ' 月分の締め日（' || to_char(v_close, 'FMMM/FMDD') || '）まであと ' || v_days || ' 日です。締めまでに最終承認されないと、変更前の賃金で計算されます'
      else null end);
end $function$
;
revoke all on function public.approval_close_info(uuid, date, integer, date, text) from public, anon, authenticated;
grant execute on function public.approval_close_info(uuid, date, integer, date, text) to service_role;
CREATE OR REPLACE FUNCTION public.hr_pay_change_request(p_user uuid, p_kind text, p_payload jsonb, p_effective_date date DEFAULT NULL::date, p_year_month text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; v_old jsonb; v_id uuid; v_warn text[] := '{}'; v_corp uuid; v_ym text;
begin
  if p_kind not in ('wage', 'bank_account') then raise exception '種類が不正です'; end if;
  if p_kind = 'bank_account' and auth.uid() is not null and auth.uid() = p_user then v_actor := auth.uid();     -- 本人の口座変更申請
  else v_actor := public.onboarding_resolve_actor(p_actor); end if;                                           -- それ以外は本部・社長・マスター
  if not exists (select 1 from users where id = p_user) then raise exception '対象の従業員が見つかりません'; end if;
  if nullif(trim(coalesce(p_reason, '')), '') is null and v_actor <> p_user then raise exception '変更の理由を入れてください'; end if;
  if p_kind = 'wage' then
    if p_effective_date is null then raise exception '適用開始日を指定してください'; end if;
    if coalesce((p_payload ->> 'wage')::int, 0) <= 0 or (p_payload ->> 'contract_id') is null or (p_payload ->> 'division') is null then raise exception '賃金の内容（契約・給与形態・金額）が足りません'; end if;
    if exists (select 1 from profile_change_requests where user_id = p_user and field = 'wage' and status = 'pending' and effective_date = p_effective_date
               and payload ->> 'contract_id' = p_payload ->> 'contract_id' and payload ->> 'division' = p_payload ->> 'division' and coalesce(payload ->> 'store_id', '') = coalesce(p_payload ->> 'store_id', '')) then
      raise exception '同じ適用開始日の賃金変更がすでに承認待ちです';
    end if;
    select jsonb_build_object('wage', w.wage, 'holiday_wage', w.holiday_wage, 'effective_date', w.effective_date) into v_old from employee_wage_settings w
     where w.user_id = p_user and w.contract_id = p_payload ->> 'contract_id' and w.division = (p_payload ->> 'division')::int and coalesce(w.store_id::text, '') = coalesce(p_payload ->> 'store_id', '') and w.effective_date <= p_effective_date
     order by w.effective_date desc limit 1;
    v_corp := public.wage_block_corp(p_user, p_payload ->> 'contract_id');
    v_ym := to_char(p_effective_date, 'YYYY-MM');
    if exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then v_warn := v_warn || text '適用開始月の給与は確定済みです（承認時に止まります。マスターが理由つきで明示したときだけ反映）'; end if;
    if p_effective_date < date_trunc('month', current_date)::date then v_warn := v_warn || text '適用開始日が過去の月です（さかのぼり分は自動では精算しません）'; end if;
    insert into profile_change_requests(user_id, field, old_value, new_value, payload, effective_date, request_reason, requested_by)
    values (p_user, 'wage', v_old::text, p_payload::text, p_payload, p_effective_date, nullif(trim(coalesce(p_reason, '')), ''), v_actor) returning id into v_id;
  else
    if coalesce(p_payload ->> 'payment_method', 'bank_transfer') = 'bank_transfer' and (nullif(p_payload ->> 'bank_code', '') is null or nullif(p_payload ->> 'branch_code', '') is null or nullif(p_payload ->> 'account_number', '') is null or nullif(p_payload ->> 'account_holder_kana', '') is null) then
      raise exception '口座の内容（銀行コード・支店コード・口座番号・名義カナ）が足りません';
    end if;
    if exists (select 1 from profile_change_requests where user_id = p_user and field = 'bank_account' and status = 'pending') then raise exception '口座変更の申請がすでに承認待ちです'; end if;
    -- 月は「希望」。どの支給回からにするかは、承認する人が必ず選んで確定する（未指定なら空のまま。自動では決めない）
    v_ym := nullif(trim(coalesce(p_year_month, '')), '');
    if v_ym is not null then
      if v_ym !~ '^\d{4}-\d{2}$' then raise exception '適用する月（YYYY-MM）が不正です'; end if;
      if pay_run_user_state(v_ym, p_user) = 'paid' then raise exception '% 月分の給与（% 支給）は支給日を過ぎています。次の支給回を選んでください', v_ym, pay_run_date(v_ym); end if;
      if pay_run_user_state(v_ym, p_user) = 'exported' then v_warn := v_warn || text '希望の支給回は振込データを出力済みです（この回から変えるには、本部の個別の確認・承認が必要です）'; end if;
    end if;
    select to_jsonb(b) - 'created_at' - 'updated_at' - 'updated_by' - 'user_id' into v_old from payroll_bank_accounts b where b.user_id = p_user;
    insert into profile_change_requests(user_id, field, old_value, new_value, payload, effective_year_month, effective_pay_date, request_reason, requested_by)
    values (p_user, 'bank_account', v_old::text, p_payload::text, p_payload, v_ym, case when v_ym is not null then pay_run_date(v_ym) end, nullif(trim(coalesce(p_reason, '')), ''), v_actor) returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'request_id', v_id, 'warnings', to_jsonb(v_warn), 'effective_year_month', v_ym, 'effective_pay_date', case when p_kind = 'bank_account' and v_ym is not null then pay_run_date(v_ym) end);
end $function$
;
CREATE OR REPLACE FUNCTION public.hr_pay_change_review(p_request uuid, p_approve boolean, p_reason text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid, p_force_closed boolean DEFAULT false, p_year_month text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; q profile_change_requests%rowtype; v_master boolean; v_corp uuid; v_ym text; r jsonb; v_apply text; v_state text;
begin
  v_actor := public.onboarding_resolve_actor(p_actor);
  select coalesce(is_master, false) into v_master from users where id = v_actor;
  select * into q from profile_change_requests where id = p_request and status = 'pending' for update;
  if q.id is null then raise exception '対象の申請が見つからないか、既に処理済みです'; end if;
  if q.field not in ('wage', 'bank_account') then raise exception 'この申請は対象外です'; end if;
  if not p_approve then
    if nullif(trim(coalesce(p_reason, '')), '') is null then raise exception '却下の理由を入れてください'; end if;
    update profile_change_requests set status = 'rejected', reviewed_by = v_actor, reviewed_at = now(), reject_reason = trim(p_reason) where id = q.id;
    return jsonb_build_object('ok', true, 'status', 'rejected');
  end if;
  -- 2 人目の確認: 申請した本人は承認できない（マスターだけは自分の申請も承認できる＝申請と承認の両方が記録に残る）
  if q.requested_by = v_actor and not v_master then raise exception '申請した人とは別の人が承認してください'; end if;
  if q.field = 'bank_account' and q.user_id = v_actor and not v_master then raise exception '自分の口座の変更は自分では承認できません'; end if;
  if q.field = 'wage' then
    v_ym := to_char(q.effective_date, 'YYYY-MM');
    v_corp := public.wage_block_corp(q.user_id, q.payload ->> 'contract_id');
    if exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then
      if not (coalesce(p_force_closed, false) and v_master and nullif(trim(coalesce(p_reason, '')), '') is not null) then
        update profile_change_requests set apply_status = 'blocked_finalized', apply_note = v_ym || ' の給与は確定済みのため自動では反映しません（適用開始日を変えて申請し直すか、マスターが理由つきで明示して承認）' where id = q.id;
        return jsonb_build_object('ok', false, 'blocked', 'finalized', 'error', v_ym || ' の給与は確定済みです。自動では上書きしません');
      end if;
    end if;
    update profile_change_requests set status = 'approved', reviewed_by = v_actor, reviewed_at = now(), reject_reason = null,
           apply_note = case when coalesce(p_force_closed, false) then '確定済みの月への反映をマスターが承認: ' || trim(p_reason) else null end where id = q.id;
    perform set_config('employee_change.via_approval', q.id::text, true);
    r := hr_save_wage(q.user_id, q.payload ->> 'contract_id', (q.payload ->> 'division')::int, nullif(q.payload ->> 'store_id', '')::uuid, (q.payload ->> 'wage')::int, nullif(q.payload ->> 'holiday_wage', '')::int, q.effective_date, v_actor);
    perform set_config('employee_change.via_approval', '', true);
    update profile_change_requests set apply_status = 'applied', applied_at = now(), apply_ref = jsonb_build_object('wage_setting_id', r ->> 'id') where id = q.id;
    update employee_change_events set source = 'request', request_table = 'profile_change_requests', request_id = q.id, requested_by = q.requested_by, requested_at = q.requested_at, approved_by = v_actor, approved_at = now()
     where user_id = q.user_id and field_group = 'wage' and txid = txid_current();
    -- スマレジへの同期はここでは行わない（登録された行は sync_status=pending。既存の賃金同期＝wage_push → 読み戻し wage_pull が拾う）
    return jsonb_build_object('ok', true, 'status', 'approved', 'apply_status', 'applied', 'wage_setting_id', r ->> 'id', 'sync', 'pending');
  end if;
  -- 口座: ここで支給回を確定する
  v_ym := nullif(trim(coalesce(p_year_month, '')), '');
  if v_ym is null then raise exception '適用する支給回（何月分の給与から新しい口座にするか）を選んでから承認してください'; end if;
  if v_ym !~ '^\d{4}-\d{2}$' then raise exception '適用する月（YYYY-MM）が不正です'; end if;
  v_state := pay_run_user_state(v_ym, q.user_id);
  if v_state = 'paid' then raise exception '% 月分の給与（% 支給）は支給日を過ぎています。次の支給回を選んでください', v_ym, pay_run_date(v_ym); end if;
  if v_state = 'exported' then
    if not (coalesce(p_force_closed, false) and nullif(trim(coalesce(p_reason, '')), '') is not null) then
      return jsonb_build_object('ok', false, 'blocked', 'exported', 'year_month', v_ym, 'pay_date', pay_run_date(v_ym), 'next_open', pay_run_next_open(),
        'error', v_ym || ' 月分（' || pay_run_date(v_ym) || ' 支給）は振込データを出力済みです。次の支給回からにするか、個別の確認・承認（理由つき）をしてください');
    end if;
    update profile_change_requests set status = 'approved', reviewed_by = v_actor, reviewed_at = now(), reject_reason = null where id = q.id;
    v_apply := hr_bank_change_apply_exception(q.id, v_ym, v_actor, p_reason);
  else
    update profile_change_requests set status = 'approved', reviewed_by = v_actor, reviewed_at = now(), reject_reason = null, effective_year_month = v_ym, effective_pay_date = pay_run_date(v_ym) where id = q.id;
    v_apply := hr_bank_change_try_apply(q.id, v_actor);
  end if;
  return jsonb_build_object('ok', true, 'status', 'approved', 'apply_status', v_apply, 'year_month', v_ym, 'pay_date', pay_run_date(v_ym), 'note', (select apply_note from profile_change_requests where id = q.id));
end $function$
;
CREATE OR REPLACE FUNCTION public.approval_finalize_wage(p_request uuid, p_actor uuid, p_force_closed boolean, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare q profile_change_requests%rowtype; v_ym text; v_corp uuid; r jsonb; v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  select * into q from profile_change_requests where id = p_request and status = 'pending' for update;
  if q.id is null or q.field <> 'wage' then raise exception '対象の申請が見つからないか、既に処理済みです'; end if;
  v_ym := to_char(q.effective_date, 'YYYY-MM');
  v_corp := public.wage_block_corp(q.user_id, q.payload ->> 'contract_id');
  -- 給与確定済みの月は自動で上書きしない。最終承認者（社長）が理由つきで明示したときだけ
  if exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then
    if not (coalesce(p_force_closed, false) and v_reason is not null) then
      update profile_change_requests set apply_status = 'blocked_finalized', apply_note = v_ym || ' の給与は確定済みのため自動では反映しません（差し戻して適用開始日を直すか、社長が理由つきで明示して最終承認）' where id = q.id;
      return jsonb_build_object('ok', false, 'blocked', 'finalized', 'error', v_ym || ' の給与は確定済みです。自動では上書きしません');
    end if;
  end if;
  update profile_change_requests set status = 'approved', reviewed_by = p_actor, reviewed_at = now(), reject_reason = null,
         apply_note = case when coalesce(p_force_closed, false) and v_reason is not null then '確定済みの月への反映を社長が承認: ' || v_reason else null end where id = q.id;
  perform set_config('employee_change.via_approval', q.id::text, true);
  r := hr_save_wage(q.user_id, q.payload ->> 'contract_id', (q.payload ->> 'division')::int, nullif(q.payload ->> 'store_id', '')::uuid, (q.payload ->> 'wage')::int, nullif(q.payload ->> 'holiday_wage', '')::int, q.effective_date, p_actor);
  perform set_config('employee_change.via_approval', '', true);
  update profile_change_requests set apply_status = 'applied', applied_at = now(), apply_ref = jsonb_build_object('wage_setting_id', r ->> 'id') where id = q.id;
  update employee_change_events set source = 'request', request_table = 'profile_change_requests', request_id = q.id, requested_by = q.requested_by, requested_at = q.requested_at, approved_by = p_actor, approved_at = now()
   where user_id = q.user_id and field_group = 'wage' and txid = txid_current();
  -- スマレジへの同期はここでは行わない（登録された行は sync_status=pending。既存の賃金同期＝wage_push → 読み戻し wage_pull が拾う）
  return jsonb_build_object('ok', true, 'apply_status', 'applied', 'wage_setting_id', r ->> 'id', 'sync', 'pending');
end $function$
;
CREATE OR REPLACE FUNCTION public.hr_approval_act_core(p_case uuid, p_action text, p_comment text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid, p_opts jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c approval_cases%rowtype; q profile_change_requests%rowtype; v_actor uuid; v_can jsonb; st jsonb; nx jsonb; v_n int; v_via text; r jsonb;
  v_comment text := nullif(trim(coalesce(p_comment, '')), ''); v_opts jsonb := coalesce(p_opts, '{}'::jsonb);
  v_payload jsonb; v_date date; v_old jsonb; v_close date; v_role text; v_block text[]; v_msg text; v_hq boolean; v_warn text[] := '{}'; v_ci jsonb; v_before jsonb;
begin
  v_actor := approval_resolve_actor(p_actor);
  select * into c from approval_cases where id = p_case for update;
  if c.id is null then raise exception '対象の申請が見つかりません'; end if;
  if c.status not in ('pending', 'returned') then raise exception 'この申請は既に処理済みです'; end if;
  if c.source_table <> 'profile_change_requests' then raise exception 'この種類の申請は、まだ共通の承認に接続していません'; end if;
  select * into q from profile_change_requests where id = c.source_id for update;
  if q.id is null or q.status <> 'pending' then raise exception '元の申請が見つからないか、既に処理済みです'; end if;
  v_n := jsonb_array_length(c.stages); st := c.stages -> c.stage_index; v_via := approval_via(v_opts);
  if p_action in ('approve', 'reject', 'return') then
    v_can := approval_can_act(c.id, v_actor);
    if not (v_can ->> 'ok')::boolean then raise exception '%', v_can ->> 'reason'; end if;
  end if;
  perform set_config('approval.in_act', q.id::text, true);

  if p_action = 'approve' then
    select r2.block_target_roles, r2.block_target_message into v_block, v_msg from approval_routes r2 where r2.request_type = c.request_type;
    select role into v_role from users where id = c.user_id;
    if v_role = any(coalesce(v_block, '{}')) then raise exception '%', coalesce(v_msg, 'この人を対象にした申請は、この手順では承認できません'); end if;
    if c.stage_index < v_n - 1 then
      -- 途中の段階: 確認の記録だけ。この時点では何も確定しない（賃金は変わらない・スマレジにも送らない）
      nx := c.stages -> (c.stage_index + 1);
      insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'confirm', v_actor, v_via, v_comment);
      update approval_cases set stage_index = c.stage_index + 1, stage_key = nx ->> 'key', stage_entered_at = now(), stage_due_at = approval_stage_due(c.stages, c.stage_index + 1, c.close_date),
             remind_count = 0, last_reminded_at = null, updated_at = now() where id = c.id;
      update profile_change_requests set apply_status = 'none', apply_note = (st ->> 'label') || '済み（' || (nx ->> 'label') || '待ち）' where id = q.id;
      perform approval_task_sync(c.id, v_actor, (st ->> 'label') || 'が済みました。次は「' || (nx ->> 'label') || '」です（まだ確定していません）');
      v_ci := approval_close_info(c.user_id, c.effective_date, p_contract => case when c.request_type = 'wage' then q.payload ->> 'contract_id' end);
      if v_ci ->> 'message' is not null then v_warn := v_warn || (v_ci ->> 'message'); end if;
      perform set_config('approval.in_act', '', true);
      return jsonb_build_object('ok', true, 'final', false, 'status', 'pending', 'stage_key', nx ->> 'key', 'stage_label', nx ->> 'label',
        'message', (st ->> 'label') || 'を記録しました。「' || (nx ->> 'label') || '」が済むまで、何も変わりません', 'warnings', to_jsonb(v_warn));
    end if;
    -- 最後の段階: 既存の確定処理へ
    if c.request_type = 'wage' then r := approval_finalize_wage(q.id, v_actor, coalesce((v_opts ->> 'force_closed')::boolean, false), v_comment);
    else raise exception 'この種類の申請は、まだ共通の承認に接続していません'; end if;
    if not coalesce((r ->> 'ok')::boolean, false) then
      perform set_config('approval.in_act', '', true);
      return r || jsonb_build_object('final', true, 'status', 'pending');
    end if;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment, detail)
    values (c.id, c.round, c.stage_index, c.stage_key, 'approve', v_actor, v_via, v_comment, case when coalesce((v_opts ->> 'force_closed')::boolean, false) then jsonb_build_object('force_closed', true) end);
    update approval_cases set status = 'approved', closed_at = now(), updated_at = now() where id = c.id;
    perform set_config('approval.in_act', '', true);
    return r || jsonb_build_object('final', true, 'status', 'approved', 'message', '最終承認して反映しました');

  elsif p_action = 'reject' then
    if v_comment is null then raise exception '却下の理由を入れてください'; end if;
    update profile_change_requests set status = 'rejected', reviewed_by = v_actor, reviewed_at = now(), reject_reason = v_comment where id = q.id;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'reject', v_actor, v_via, v_comment);
    update approval_cases set status = 'rejected', closed_at = now(), updated_at = now() where id = c.id;
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'rejected', 'message', '却下しました（何も変わっていません）');

  elsif p_action = 'return' then
    if v_comment is null then raise exception '差し戻しの理由を入れてください'; end if;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'return', v_actor, v_via, v_comment);
    update approval_cases set status = 'returned', stage_due_at = null, remind_count = 0, last_reminded_at = null, updated_at = now() where id = c.id;
    update profile_change_requests set apply_status = 'none', apply_note = '差し戻し中（申請した人の修正待ち）: ' || v_comment where id = q.id;
    perform approval_task_sync(c.id, v_actor, '差し戻しました（申請した人が修正して再申請します）');
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'returned', 'message', '差し戻しました（申請した人が直して再申請できます。何も変わっていません）');

  elsif p_action = 'resubmit' then
    if c.status <> 'returned' then raise exception '再申請できるのは、差し戻された申請だけです'; end if;
    if v_actor is distinct from c.requested_by then raise exception '再申請できるのは、申請した人だけです'; end if;
    v_payload := coalesce(v_opts -> 'payload', q.payload); v_date := coalesce(nullif(v_opts ->> 'effective_date', '')::date, q.effective_date);
    if c.request_type = 'wage' then
      if v_date is null then raise exception '適用開始日を指定してください'; end if;
      if coalesce((v_payload ->> 'wage')::int, 0) <= 0 or (v_payload ->> 'contract_id') is null or (v_payload ->> 'division') is null then raise exception '賃金の内容（契約・給与形態・金額）が足りません'; end if;
      if exists (select 1 from profile_change_requests p where p.id <> q.id and p.user_id = q.user_id and p.field = 'wage' and p.status = 'pending' and p.effective_date = v_date
                 and p.payload ->> 'contract_id' = v_payload ->> 'contract_id' and p.payload ->> 'division' = v_payload ->> 'division' and coalesce(p.payload ->> 'store_id', '') = coalesce(v_payload ->> 'store_id', '')) then
        raise exception '同じ適用開始日の賃金変更がすでに承認待ちです';
      end if;
      select jsonb_build_object('wage', w.wage, 'holiday_wage', w.holiday_wage, 'effective_date', w.effective_date) into v_old from employee_wage_settings w
       where w.user_id = q.user_id and w.contract_id = v_payload ->> 'contract_id' and w.division = (v_payload ->> 'division')::int and coalesce(w.store_id::text, '') = coalesce(v_payload ->> 'store_id', '') and w.effective_date <= v_date
       order by w.effective_date desc limit 1;
    else v_old := q.old_value::jsonb; end if;
    v_before := jsonb_build_object('payload', q.payload, 'effective_date', q.effective_date, 'reason', q.request_reason);
    update profile_change_requests set payload = v_payload, new_value = v_payload::text, old_value = v_old::text, effective_date = v_date,
           request_reason = coalesce(nullif(trim(coalesce(v_opts ->> 'reason', '')), ''), q.request_reason), apply_status = 'none', apply_note = null where id = q.id;
    v_close := case when v_date is not null then (date_trunc('month', v_date) + interval '1 month' - interval '1 day')::date end;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment, detail)
    values (c.id, c.round + 1, 0, c.stages -> 0 ->> 'key', 'resubmit', v_actor, v_via, v_comment,
            jsonb_build_object('before', v_before, 'after', jsonb_build_object('payload', v_payload, 'effective_date', v_date, 'reason', coalesce(nullif(trim(coalesce(v_opts ->> 'reason', '')), ''), q.request_reason))));
    update approval_cases set status = 'pending', round = c.round + 1, resubmit_count = c.resubmit_count + 1, stage_index = 0, stage_key = c.stages -> 0 ->> 'key', effective_date = v_date, close_date = v_close,
           stage_entered_at = now(), stage_due_at = approval_stage_due(c.stages, 0, v_close), remind_count = 0, last_reminded_at = null, updated_at = now() where id = c.id;
    perform approval_task_sync(c.id, v_actor, '修正して再申請されました（最初の段階からやり直します）');
    v_ci := approval_close_info(c.user_id, v_date, p_contract => case when c.request_type = 'wage' then v_payload ->> 'contract_id' end);
    if v_ci ->> 'message' is not null then v_warn := v_warn || (v_ci ->> 'message'); end if;
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'pending', 'stage_key', c.stages -> 0 ->> 'key', 'stage_label', c.stages -> 0 ->> 'label', 'message', '再申請しました（' || (c.stages -> 0 ->> 'label') || 'からやり直します）', 'warnings', to_jsonb(v_warn));

  elsif p_action = 'cancel' then
    select (u.is_master or u.role in ('CEO', 'HQ')) into v_hq from users u where u.id = v_actor;
    if v_actor is distinct from c.requested_by and not coalesce(v_hq, false) then raise exception '取り下げできるのは、申請した人か本部の人だけです'; end if;
    update profile_change_requests set status = 'cancelled', reviewed_by = v_actor, reviewed_at = now() where id = q.id;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'cancel', v_actor, v_via, v_comment);
    update approval_cases set status = 'cancelled', closed_at = now(), updated_at = now() where id = c.id;
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'cancelled', 'message', '取り下げました');
  end if;
  raise exception '操作の種類が不正です';
end $function$
;
CREATE OR REPLACE FUNCTION public.approval_case_json(p_case uuid, p_viewer uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c approval_cases%rowtype; st jsonb; v_can jsonb; v_route approval_routes%rowtype; v_dead text; v_hq boolean;
begin
  select * into c from approval_cases where id = p_case;
  if c.id is null then return null; end if;
  st := c.stages -> c.stage_index;
  select * into v_route from approval_routes where request_type = c.request_type;
  v_can := case when p_viewer is null then jsonb_build_object('ok', false) else approval_can_act(c.id, p_viewer) end;
  select (u.is_master or u.role in ('CEO', 'HQ')) into v_hq from users u where u.id = p_viewer;
  v_dead := case when c.status <> 'pending' or c.stage_due_at is null then 'none' when now() > c.stage_due_at then 'overdue' when c.stage_due_at - now() < interval '24 hours' then 'soon' else 'ok' end;
  return jsonb_build_object('case_id', c.id, 'request_type', c.request_type, 'type_label', v_route.label, 'source_id', c.source_id,
    'user_id', c.user_id, 'user_name', (select name from users u where u.id = c.user_id),
    'stores', (select string_agg(s.name, '・' order by us.is_primary desc, s.sort_order) from user_stores us join stores s on s.id = us.store_id where us.user_id = c.user_id),
    'requested_by_name', (select name from users u where u.id = c.requested_by), 'requested_at', c.requested_at, 'effective_date', c.effective_date,
    'status', c.status, 'status_label', case c.status when 'pending' then (st ->> 'label') || '待ち' when 'returned' then '差し戻し中（申請した人の修正待ち）' when 'approved' then '承認済み' when 'rejected' then '却下' else '取り下げ' end,
    'stage_index', c.stage_index, 'stage_count', jsonb_array_length(c.stages), 'stage_key', c.stage_key, 'stage_label', st ->> 'label', 'stage_roles', approval_role_label(st -> 'roles'),
    'is_final_stage', c.stage_index = jsonb_array_length(c.stages) - 1,
    'flow', (select jsonb_agg(x ->> 'label' order by o) from jsonb_array_elements(c.stages) with ordinality t(x, o)),
    'stage_entered_at', c.stage_entered_at, 'stage_due_at', c.stage_due_at, 'deadline_state', v_dead,
    'close', case when c.status in ('pending', 'returned') then approval_close_info(c.user_id, c.effective_date, v_route.close_warn_days, p_contract => case when c.request_type = 'wage' and c.source_table = 'profile_change_requests' then (select pcr.payload ->> 'contract_id' from profile_change_requests pcr where pcr.id = c.source_id) end) else jsonb_build_object('state', 'none') end,
    'round', c.round, 'resubmit_count', c.resubmit_count, 'closed_at', c.closed_at,
    'confirmed_by_name', (select (select name from users u where u.id = a.actor_id) from approval_actions a where a.case_id = c.id and a.round = c.round and a.action = 'confirm' order by a.at desc limit 1),
    'can_act', coalesce((v_can ->> 'ok')::boolean, false), 'cannot_act_reason', v_can ->> 'reason',
    'can_resubmit', c.status = 'returned' and p_viewer is not null and p_viewer = c.requested_by,
    'can_cancel', c.status in ('pending', 'returned') and p_viewer is not null and (p_viewer = c.requested_by or coalesce(v_hq, false)),
    'mine', p_viewer is not null and p_viewer = c.requested_by,
    'history', (select coalesce(jsonb_agg(jsonb_build_object('action', a.action,
                   'action_label', case a.action when 'submit' then '申請' when 'confirm' then (c.stages -> a.stage_index ->> 'label') when 'approve' then (c.stages -> a.stage_index ->> 'label') when 'reject' then '却下'
                                    when 'return' then '差し戻し' when 'resubmit' then '再申請' when 'cancel' then '取り下げ' when 'remind' then 'リマインド' else '自動' end,
                   'stage_label', c.stages -> a.stage_index ->> 'label', 'round', a.round, 'actor_name', (select name from users u where u.id = a.actor_id), 'via', a.via, 'comment', a.comment, 'at', a.at) order by a.at, a.id), '[]'::jsonb)
                from approval_actions a where a.case_id = c.id));
end $function$
;
do $t$ declare v_res text := ''; v_lg uuid; v_th uuid; v_c_lg text; v_c_th text; v_u_th uuid; v_u_lg uuid; v_x uuid; v_acl text;
begin
  select id into v_lg from corporations where name = 'LiveGate'; select id into v_th from corporations where name = 'トーホー';
  select contract_id into v_c_lg from smaregi_contracts where corporation_id = v_lg limit 1;
  select contract_id into v_c_th from smaregi_contracts where corporation_id = v_th limit 1;
  select us.user_id into v_u_th from user_stores us join stores s on s.id = us.store_id where us.is_primary and s.corporation_id = v_th and not exists (select 1 from user_stores u2 where u2.user_id = us.user_id and u2.is_primary and u2.store_id <> us.store_id) order by us.user_id limit 1;
  select us.user_id into v_u_lg from user_stores us join stores s on s.id = us.store_id where us.is_primary and s.corporation_id = v_lg and not exists (select 1 from user_stores u2 where u2.user_id = us.user_id and u2.is_primary and u2.store_id <> us.store_id) order by us.user_id limit 1;
  v_res := v_res || 'S1=' || case when v_c_lg is not null and v_u_th is not null and public.wage_block_corp(v_u_th, v_c_lg) = v_lg then 'OK' else 'NG' end || ' ';
  v_res := v_res || 'S2=' || case when v_c_th is not null and v_u_lg is not null and public.wage_block_corp(v_u_lg, v_c_th) = v_th then 'OK' else 'NG' end || ' ';
  v_res := v_res || 'S3=' || case when public.wage_block_corp(v_u_th, 'no-such-contract') = v_th and public.wage_block_corp(v_u_lg, null) = v_lg then 'OK' else 'NG' end || ' ';
  insert into smaregi_contracts(contract_id, corporation_id, label, is_default, is_active) values ('__test_no_corp__', null, 'test', false, false);
  v_res := v_res || 'S4=' || case when public.wage_block_corp(v_u_th, '__test_no_corp__') = v_th then 'OK' else 'NG' end || ' ';
  v_x := gen_random_uuid();
  v_res := v_res || 'S5=' || case when public.wage_block_corp(v_x, 'no-such-contract') is null then 'OK' else 'NG' end || ' ';
  -- S6 形: 3関数＋close_info＋act_core＋case_json が新しい形。古い「主な所属店の法人を直接取る行」は残っていない。approval_close_info は1つだけ（5引数）。
  v_res := v_res || 'S6=' || case when
        (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname in ('hr_pay_change_request','hr_pay_change_review','approval_finalize_wage','approval_close_info') and prosrc like '%wage_block_corp(%' and prosrc not like '%select s.corporation_id into v_corp%') = 4
    and (select length(prosrc) - length(replace(prosrc, 'p_contract =>', '')) from pg_proc where proname = 'hr_approval_act_core' and pronamespace = 'public'::regnamespace) = 2 * length('p_contract =>')
    and (select prosrc like '%p_contract =>%' from pg_proc where proname = 'approval_case_json' and pronamespace = 'public'::regnamespace)
    and (select count(*) from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace) = 1
    and (select pronargs from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace) = 5 then 'OK' else 'NG' end || ' ';
  -- S7 権限: 補助関数は外部から呼べない。approval_close_info は従来どおり（postgres と service_role だけ）で、ほかの5つの権限は変わらない。
  v_res := v_res || 'S7=' || case when not has_function_privilege('anon', 'public.wage_block_corp(uuid, text)', 'execute') and not has_function_privilege('authenticated', 'public.wage_block_corp(uuid, text)', 'execute')
    and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = 'public.approval_close_info(uuid, date, integer, date, text)'::regprocedure) = (select v from _st where k = 'acl_approval_close_info')
    and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'hr_pay_change_request' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_hr_pay_change_request') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'hr_pay_change_review' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_hr_pay_change_review') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'approval_finalize_wage' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_approval_finalize_wage') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'hr_approval_act_core' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_hr_approval_act_core') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'approval_case_json' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_approval_case_json') then 'OK' else 'NG' end || ' ';
  insert into _st values ('res', v_res);
end $t$;
-- S8 承認の通し（途中の確認・最後の反映・画面の表示・申請時の注意の4つが同じ答えになること）。外へ送る処理の待ち行は取り消しで消える。
create or replace function pg_temp._scn(p_user uuid, p_contract text, p_ym text, p_expect boolean, p_req uuid, p_hq uuid, p_ceo uuid) returns text language plpgsql as $f$
declare v_rq jsonb; v_rid uuid; v_case uuid; v_json jsonb; v_r1 jsonb; v_r2 jsonb; a boolean; b boolean; c boolean; d boolean;
begin
  v_rq := hr_pay_change_request(p_user, 'wage', jsonb_build_object('contract_id', p_contract, 'division', 0, 'wage', 1100), (p_ym || '-01')::date, null, '試験（取り消し前提）', p_req);
  v_rid := (v_rq ->> 'request_id')::uuid;
  select id into v_case from approval_cases where source_table = 'profile_change_requests' and source_id = v_rid;
  if v_case is null then return 'NG(案件が作られません)'; end if;
  a := (v_rq ->> 'warnings') like '%給与は確定済み%';
  v_json := approval_case_json(v_case, p_req);
  b := (v_json -> 'close' ->> 'state') = 'finalized';
  v_r1 := hr_approval_act_core(v_case, 'approve', '試験・本部確認', p_hq, '{}'::jsonb);
  c := coalesce((v_r1 ->> 'warnings') like '%給与は確定済み%', false);
  v_r2 := hr_approval_act_core(v_case, 'approve', '試験・最終承認', p_ceo, '{}'::jsonb);
  d := (v_r2 ->> 'blocked') = 'finalized' and not coalesce((v_r2 ->> 'ok')::boolean, false);
  if a = p_expect and b = p_expect and c = p_expect and d = p_expect and (p_expect or coalesce((v_r2 ->> 'ok')::boolean, false)) then return 'OK'; end if;
  return 'NG(申請時=' || a || ' 画面=' || b || ' 途中=' || c || ' 最後=' || d || ' 最後の返事=' || left(v_r2::text, 120) || ')';
end $f$;
do $t$ declare v_res text := ''; v_lg uuid; v_th uuid; v_ceo uuid; v_hq uuid; v_uth uuid; v_ulg uuid; v_c_lg text; v_c_th text; v_n0 bigint;
begin
 begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true); perform set_config('request.jwt.claim.sub', '', true);
  select id into v_lg from corporations where name = 'LiveGate'; select id into v_th from corporations where name = 'トーホー';
  select contract_id into v_c_lg from smaregi_contracts where corporation_id = v_lg and is_active limit 1;
  select contract_id into v_c_th from smaregi_contracts where corporation_id = v_th and is_active limit 1;
  select id into v_ceo from users where is_active and role = 'CEO' and is_master order by id limit 1;
  select id into v_hq from users where is_active and role = 'HQ' and id <> v_ceo order by id limit 1;
  -- 実際にある組み合わせから選ぶ: トーホー所属×LiveGate契約 / LiveGate所属×トーホー契約（社長・本部の操作者と、社長の役割の人は除く）
  select w.user_id into v_uth from employee_wage_settings w join users u on u.id = w.user_id where w.contract_id = v_c_lg and u.is_active and u.role <> 'CEO' and w.user_id not in (v_ceo, v_hq)
     and (select s.corporation_id from user_stores us join stores s on s.id = us.store_id where us.user_id = w.user_id order by us.is_primary desc, s.sort_order limit 1) = v_th order by w.user_id limit 1;
  select w.user_id into v_ulg from employee_wage_settings w join users u on u.id = w.user_id where w.contract_id = v_c_th and u.is_active and u.role <> 'CEO' and w.user_id not in (v_ceo, v_hq)
     and (select s.corporation_id from user_stores us join stores s on s.id = us.store_id where us.user_id = w.user_id order by us.is_primary desc, s.sort_order limit 1) = v_lg order by w.user_id limit 1;
  if v_ceo is null or v_hq is null or v_uth is null or v_ulg is null then insert into _st values ('res8', 'S8=NG(必要な人が見つかりません ceo=' || coalesce(v_ceo::text,'-') || ' hq=' || coalesce(v_hq::text,'-') || ' uth=' || coalesce(v_uth::text,'-') || ' ulg=' || coalesce(v_ulg::text,'-') || ') '); return; end if;
  alter table public.payroll_finalized disable trigger payroll_finalized_wage_guard;
  update approval_routes set active = true where request_type = 'wage';   -- 本番では賃金の新しい承認の流れはまだ無効。試験の中だけ有効にする（取り消される）
  insert into payroll_finalized(year_month, corporation_id) values ('2099-01', v_lg), ('2099-02', v_th);   -- 2099-01=LiveGateだけ確定 / 2099-02=トーホーだけ確定
  select count(*) into v_n0 from net.http_request_queue;
  begin v_res := v_res || 'S8A=' || pg_temp._scn(v_uth, v_c_lg, '2099-01', true,  v_ceo, v_hq, v_ceo) || ' '; exception when others then v_res := v_res || 'S8A=NG(' || left(sqlerrm, 160) || ') '; end;
  begin v_res := v_res || 'S8B=' || pg_temp._scn(v_uth, v_c_lg, '2099-02', false, v_ceo, v_hq, v_ceo) || ' '; exception when others then v_res := v_res || 'S8B=NG(' || left(sqlerrm, 160) || ') '; end;
  begin v_res := v_res || 'S8C=' || pg_temp._scn(v_ulg, v_c_th, '2099-02', true,  v_ceo, v_hq, v_ceo) || ' '; exception when others then v_res := v_res || 'S8C=NG(' || left(sqlerrm, 160) || ') '; end;
  begin v_res := v_res || 'S8D=' || pg_temp._scn(v_ulg, v_c_th, '2099-01', false, v_ceo, v_hq, v_ceo) || ' '; exception when others then v_res := v_res || 'S8D=NG(' || left(sqlerrm, 160) || ') '; end;
  insert into _st values ('res8', v_res), ('I1', ((select count(*) from net.http_request_queue) - v_n0)::text);
 exception when others then
  insert into _st values ('res8', 'S8=NG(準備で失敗: ' || left(sqlerrm, 200) || ') '), ('I1', '-');
 end;
end $t$;
drop function if exists public.approval_close_info(uuid, date, integer, date, text);
CREATE OR REPLACE FUNCTION public.approval_close_info(p_user uuid, p_effective date, p_warn_days integer DEFAULT 7, p_today date DEFAULT ((now() AT TIME ZONE 'Asia/Tokyo'::text))::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_close date; v_ym text; v_corp uuid; v_state text; v_days int;
begin
  if p_effective is null then return jsonb_build_object('state', 'none'); end if;
  v_close := (date_trunc('month', p_effective) + interval '1 month' - interval '1 day')::date;
  v_ym := to_char(p_effective, 'YYYY-MM');
  select s.corporation_id into v_corp from user_stores us join stores s on s.id = us.store_id where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1;
  v_days := v_close - p_today;
  v_state := case when exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then 'finalized'
                  when v_days < 0 then 'passed' when v_days <= coalesce(p_warn_days, 7) then 'soon' else 'ok' end;
  return jsonb_build_object('state', v_state, 'close_date', v_close, 'year_month', v_ym, 'days_left', v_days,
    'message', case v_state
      when 'finalized' then v_ym || ' 月分の給与は確定済みです（最終承認のときに止まります）'
      when 'passed' then v_ym || ' 月分の締め日（' || to_char(v_close, 'FMMM/FMDD') || '）を過ぎています。給与の確定までに最終承認されないと、変更前の賃金で計算されます'
      when 'soon' then v_ym || ' 月分の締め日（' || to_char(v_close, 'FMMM/FMDD') || '）まであと ' || v_days || ' 日です。締めまでに最終承認されないと、変更前の賃金で計算されます'
      else null end);
end $function$
;
revoke all on function public.approval_close_info(uuid, date, integer, date) from public, anon, authenticated;
grant execute on function public.approval_close_info(uuid, date, integer, date) to service_role;
CREATE OR REPLACE FUNCTION public.hr_pay_change_request(p_user uuid, p_kind text, p_payload jsonb, p_effective_date date DEFAULT NULL::date, p_year_month text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; v_old jsonb; v_id uuid; v_warn text[] := '{}'; v_corp uuid; v_ym text;
begin
  if p_kind not in ('wage', 'bank_account') then raise exception '種類が不正です'; end if;
  if p_kind = 'bank_account' and auth.uid() is not null and auth.uid() = p_user then v_actor := auth.uid();     -- 本人の口座変更申請
  else v_actor := public.onboarding_resolve_actor(p_actor); end if;                                           -- それ以外は本部・社長・マスター
  if not exists (select 1 from users where id = p_user) then raise exception '対象の従業員が見つかりません'; end if;
  if nullif(trim(coalesce(p_reason, '')), '') is null and v_actor <> p_user then raise exception '変更の理由を入れてください'; end if;
  if p_kind = 'wage' then
    if p_effective_date is null then raise exception '適用開始日を指定してください'; end if;
    if coalesce((p_payload ->> 'wage')::int, 0) <= 0 or (p_payload ->> 'contract_id') is null or (p_payload ->> 'division') is null then raise exception '賃金の内容（契約・給与形態・金額）が足りません'; end if;
    if exists (select 1 from profile_change_requests where user_id = p_user and field = 'wage' and status = 'pending' and effective_date = p_effective_date
               and payload ->> 'contract_id' = p_payload ->> 'contract_id' and payload ->> 'division' = p_payload ->> 'division' and coalesce(payload ->> 'store_id', '') = coalesce(p_payload ->> 'store_id', '')) then
      raise exception '同じ適用開始日の賃金変更がすでに承認待ちです';
    end if;
    select jsonb_build_object('wage', w.wage, 'holiday_wage', w.holiday_wage, 'effective_date', w.effective_date) into v_old from employee_wage_settings w
     where w.user_id = p_user and w.contract_id = p_payload ->> 'contract_id' and w.division = (p_payload ->> 'division')::int and coalesce(w.store_id::text, '') = coalesce(p_payload ->> 'store_id', '') and w.effective_date <= p_effective_date
     order by w.effective_date desc limit 1;
    select s.corporation_id into v_corp from user_stores us join stores s on s.id = us.store_id where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1;
    v_ym := to_char(p_effective_date, 'YYYY-MM');
    if exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then v_warn := v_warn || text '適用開始月の給与は確定済みです（承認時に止まります。マスターが理由つきで明示したときだけ反映）'; end if;
    if p_effective_date < date_trunc('month', current_date)::date then v_warn := v_warn || text '適用開始日が過去の月です（さかのぼり分は自動では精算しません）'; end if;
    insert into profile_change_requests(user_id, field, old_value, new_value, payload, effective_date, request_reason, requested_by)
    values (p_user, 'wage', v_old::text, p_payload::text, p_payload, p_effective_date, nullif(trim(coalesce(p_reason, '')), ''), v_actor) returning id into v_id;
  else
    if coalesce(p_payload ->> 'payment_method', 'bank_transfer') = 'bank_transfer' and (nullif(p_payload ->> 'bank_code', '') is null or nullif(p_payload ->> 'branch_code', '') is null or nullif(p_payload ->> 'account_number', '') is null or nullif(p_payload ->> 'account_holder_kana', '') is null) then
      raise exception '口座の内容（銀行コード・支店コード・口座番号・名義カナ）が足りません';
    end if;
    if exists (select 1 from profile_change_requests where user_id = p_user and field = 'bank_account' and status = 'pending') then raise exception '口座変更の申請がすでに承認待ちです'; end if;
    -- 月は「希望」。どの支給回からにするかは、承認する人が必ず選んで確定する（未指定なら空のまま。自動では決めない）
    v_ym := nullif(trim(coalesce(p_year_month, '')), '');
    if v_ym is not null then
      if v_ym !~ '^\d{4}-\d{2}$' then raise exception '適用する月（YYYY-MM）が不正です'; end if;
      if pay_run_user_state(v_ym, p_user) = 'paid' then raise exception '% 月分の給与（% 支給）は支給日を過ぎています。次の支給回を選んでください', v_ym, pay_run_date(v_ym); end if;
      if pay_run_user_state(v_ym, p_user) = 'exported' then v_warn := v_warn || text '希望の支給回は振込データを出力済みです（この回から変えるには、本部の個別の確認・承認が必要です）'; end if;
    end if;
    select to_jsonb(b) - 'created_at' - 'updated_at' - 'updated_by' - 'user_id' into v_old from payroll_bank_accounts b where b.user_id = p_user;
    insert into profile_change_requests(user_id, field, old_value, new_value, payload, effective_year_month, effective_pay_date, request_reason, requested_by)
    values (p_user, 'bank_account', v_old::text, p_payload::text, p_payload, v_ym, case when v_ym is not null then pay_run_date(v_ym) end, nullif(trim(coalesce(p_reason, '')), ''), v_actor) returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'request_id', v_id, 'warnings', to_jsonb(v_warn), 'effective_year_month', v_ym, 'effective_pay_date', case when p_kind = 'bank_account' and v_ym is not null then pay_run_date(v_ym) end);
end $function$
;
CREATE OR REPLACE FUNCTION public.hr_pay_change_review(p_request uuid, p_approve boolean, p_reason text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid, p_force_closed boolean DEFAULT false, p_year_month text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; q profile_change_requests%rowtype; v_master boolean; v_corp uuid; v_ym text; r jsonb; v_apply text; v_state text;
begin
  v_actor := public.onboarding_resolve_actor(p_actor);
  select coalesce(is_master, false) into v_master from users where id = v_actor;
  select * into q from profile_change_requests where id = p_request and status = 'pending' for update;
  if q.id is null then raise exception '対象の申請が見つからないか、既に処理済みです'; end if;
  if q.field not in ('wage', 'bank_account') then raise exception 'この申請は対象外です'; end if;
  if not p_approve then
    if nullif(trim(coalesce(p_reason, '')), '') is null then raise exception '却下の理由を入れてください'; end if;
    update profile_change_requests set status = 'rejected', reviewed_by = v_actor, reviewed_at = now(), reject_reason = trim(p_reason) where id = q.id;
    return jsonb_build_object('ok', true, 'status', 'rejected');
  end if;
  -- 2 人目の確認: 申請した本人は承認できない（マスターだけは自分の申請も承認できる＝申請と承認の両方が記録に残る）
  if q.requested_by = v_actor and not v_master then raise exception '申請した人とは別の人が承認してください'; end if;
  if q.field = 'bank_account' and q.user_id = v_actor and not v_master then raise exception '自分の口座の変更は自分では承認できません'; end if;
  if q.field = 'wage' then
    v_ym := to_char(q.effective_date, 'YYYY-MM');
    select s.corporation_id into v_corp from user_stores us join stores s on s.id = us.store_id where us.user_id = q.user_id order by us.is_primary desc, s.sort_order limit 1;
    if exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then
      if not (coalesce(p_force_closed, false) and v_master and nullif(trim(coalesce(p_reason, '')), '') is not null) then
        update profile_change_requests set apply_status = 'blocked_finalized', apply_note = v_ym || ' の給与は確定済みのため自動では反映しません（適用開始日を変えて申請し直すか、マスターが理由つきで明示して承認）' where id = q.id;
        return jsonb_build_object('ok', false, 'blocked', 'finalized', 'error', v_ym || ' の給与は確定済みです。自動では上書きしません');
      end if;
    end if;
    update profile_change_requests set status = 'approved', reviewed_by = v_actor, reviewed_at = now(), reject_reason = null,
           apply_note = case when coalesce(p_force_closed, false) then '確定済みの月への反映をマスターが承認: ' || trim(p_reason) else null end where id = q.id;
    perform set_config('employee_change.via_approval', q.id::text, true);
    r := hr_save_wage(q.user_id, q.payload ->> 'contract_id', (q.payload ->> 'division')::int, nullif(q.payload ->> 'store_id', '')::uuid, (q.payload ->> 'wage')::int, nullif(q.payload ->> 'holiday_wage', '')::int, q.effective_date, v_actor);
    perform set_config('employee_change.via_approval', '', true);
    update profile_change_requests set apply_status = 'applied', applied_at = now(), apply_ref = jsonb_build_object('wage_setting_id', r ->> 'id') where id = q.id;
    update employee_change_events set source = 'request', request_table = 'profile_change_requests', request_id = q.id, requested_by = q.requested_by, requested_at = q.requested_at, approved_by = v_actor, approved_at = now()
     where user_id = q.user_id and field_group = 'wage' and txid = txid_current();
    -- スマレジへの同期はここでは行わない（登録された行は sync_status=pending。既存の賃金同期＝wage_push → 読み戻し wage_pull が拾う）
    return jsonb_build_object('ok', true, 'status', 'approved', 'apply_status', 'applied', 'wage_setting_id', r ->> 'id', 'sync', 'pending');
  end if;
  -- 口座: ここで支給回を確定する
  v_ym := nullif(trim(coalesce(p_year_month, '')), '');
  if v_ym is null then raise exception '適用する支給回（何月分の給与から新しい口座にするか）を選んでから承認してください'; end if;
  if v_ym !~ '^\d{4}-\d{2}$' then raise exception '適用する月（YYYY-MM）が不正です'; end if;
  v_state := pay_run_user_state(v_ym, q.user_id);
  if v_state = 'paid' then raise exception '% 月分の給与（% 支給）は支給日を過ぎています。次の支給回を選んでください', v_ym, pay_run_date(v_ym); end if;
  if v_state = 'exported' then
    if not (coalesce(p_force_closed, false) and nullif(trim(coalesce(p_reason, '')), '') is not null) then
      return jsonb_build_object('ok', false, 'blocked', 'exported', 'year_month', v_ym, 'pay_date', pay_run_date(v_ym), 'next_open', pay_run_next_open(),
        'error', v_ym || ' 月分（' || pay_run_date(v_ym) || ' 支給）は振込データを出力済みです。次の支給回からにするか、個別の確認・承認（理由つき）をしてください');
    end if;
    update profile_change_requests set status = 'approved', reviewed_by = v_actor, reviewed_at = now(), reject_reason = null where id = q.id;
    v_apply := hr_bank_change_apply_exception(q.id, v_ym, v_actor, p_reason);
  else
    update profile_change_requests set status = 'approved', reviewed_by = v_actor, reviewed_at = now(), reject_reason = null, effective_year_month = v_ym, effective_pay_date = pay_run_date(v_ym) where id = q.id;
    v_apply := hr_bank_change_try_apply(q.id, v_actor);
  end if;
  return jsonb_build_object('ok', true, 'status', 'approved', 'apply_status', v_apply, 'year_month', v_ym, 'pay_date', pay_run_date(v_ym), 'note', (select apply_note from profile_change_requests where id = q.id));
end $function$
;
CREATE OR REPLACE FUNCTION public.approval_finalize_wage(p_request uuid, p_actor uuid, p_force_closed boolean, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare q profile_change_requests%rowtype; v_ym text; v_corp uuid; r jsonb; v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  select * into q from profile_change_requests where id = p_request and status = 'pending' for update;
  if q.id is null or q.field <> 'wage' then raise exception '対象の申請が見つからないか、既に処理済みです'; end if;
  v_ym := to_char(q.effective_date, 'YYYY-MM');
  select s.corporation_id into v_corp from user_stores us join stores s on s.id = us.store_id where us.user_id = q.user_id order by us.is_primary desc, s.sort_order limit 1;
  -- 給与確定済みの月は自動で上書きしない。最終承認者（社長）が理由つきで明示したときだけ
  if exists (select 1 from payroll_finalized f where f.year_month = v_ym and (v_corp is null or f.corporation_id = v_corp)) then
    if not (coalesce(p_force_closed, false) and v_reason is not null) then
      update profile_change_requests set apply_status = 'blocked_finalized', apply_note = v_ym || ' の給与は確定済みのため自動では反映しません（差し戻して適用開始日を直すか、社長が理由つきで明示して最終承認）' where id = q.id;
      return jsonb_build_object('ok', false, 'blocked', 'finalized', 'error', v_ym || ' の給与は確定済みです。自動では上書きしません');
    end if;
  end if;
  update profile_change_requests set status = 'approved', reviewed_by = p_actor, reviewed_at = now(), reject_reason = null,
         apply_note = case when coalesce(p_force_closed, false) and v_reason is not null then '確定済みの月への反映を社長が承認: ' || v_reason else null end where id = q.id;
  perform set_config('employee_change.via_approval', q.id::text, true);
  r := hr_save_wage(q.user_id, q.payload ->> 'contract_id', (q.payload ->> 'division')::int, nullif(q.payload ->> 'store_id', '')::uuid, (q.payload ->> 'wage')::int, nullif(q.payload ->> 'holiday_wage', '')::int, q.effective_date, p_actor);
  perform set_config('employee_change.via_approval', '', true);
  update profile_change_requests set apply_status = 'applied', applied_at = now(), apply_ref = jsonb_build_object('wage_setting_id', r ->> 'id') where id = q.id;
  update employee_change_events set source = 'request', request_table = 'profile_change_requests', request_id = q.id, requested_by = q.requested_by, requested_at = q.requested_at, approved_by = p_actor, approved_at = now()
   where user_id = q.user_id and field_group = 'wage' and txid = txid_current();
  -- スマレジへの同期はここでは行わない（登録された行は sync_status=pending。既存の賃金同期＝wage_push → 読み戻し wage_pull が拾う）
  return jsonb_build_object('ok', true, 'apply_status', 'applied', 'wage_setting_id', r ->> 'id', 'sync', 'pending');
end $function$
;
CREATE OR REPLACE FUNCTION public.hr_approval_act_core(p_case uuid, p_action text, p_comment text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid, p_opts jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c approval_cases%rowtype; q profile_change_requests%rowtype; v_actor uuid; v_can jsonb; st jsonb; nx jsonb; v_n int; v_via text; r jsonb;
  v_comment text := nullif(trim(coalesce(p_comment, '')), ''); v_opts jsonb := coalesce(p_opts, '{}'::jsonb);
  v_payload jsonb; v_date date; v_old jsonb; v_close date; v_role text; v_block text[]; v_msg text; v_hq boolean; v_warn text[] := '{}'; v_ci jsonb; v_before jsonb;
begin
  v_actor := approval_resolve_actor(p_actor);
  select * into c from approval_cases where id = p_case for update;
  if c.id is null then raise exception '対象の申請が見つかりません'; end if;
  if c.status not in ('pending', 'returned') then raise exception 'この申請は既に処理済みです'; end if;
  if c.source_table <> 'profile_change_requests' then raise exception 'この種類の申請は、まだ共通の承認に接続していません'; end if;
  select * into q from profile_change_requests where id = c.source_id for update;
  if q.id is null or q.status <> 'pending' then raise exception '元の申請が見つからないか、既に処理済みです'; end if;
  v_n := jsonb_array_length(c.stages); st := c.stages -> c.stage_index; v_via := approval_via(v_opts);
  if p_action in ('approve', 'reject', 'return') then
    v_can := approval_can_act(c.id, v_actor);
    if not (v_can ->> 'ok')::boolean then raise exception '%', v_can ->> 'reason'; end if;
  end if;
  perform set_config('approval.in_act', q.id::text, true);

  if p_action = 'approve' then
    select r2.block_target_roles, r2.block_target_message into v_block, v_msg from approval_routes r2 where r2.request_type = c.request_type;
    select role into v_role from users where id = c.user_id;
    if v_role = any(coalesce(v_block, '{}')) then raise exception '%', coalesce(v_msg, 'この人を対象にした申請は、この手順では承認できません'); end if;
    if c.stage_index < v_n - 1 then
      -- 途中の段階: 確認の記録だけ。この時点では何も確定しない（賃金は変わらない・スマレジにも送らない）
      nx := c.stages -> (c.stage_index + 1);
      insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'confirm', v_actor, v_via, v_comment);
      update approval_cases set stage_index = c.stage_index + 1, stage_key = nx ->> 'key', stage_entered_at = now(), stage_due_at = approval_stage_due(c.stages, c.stage_index + 1, c.close_date),
             remind_count = 0, last_reminded_at = null, updated_at = now() where id = c.id;
      update profile_change_requests set apply_status = 'none', apply_note = (st ->> 'label') || '済み（' || (nx ->> 'label') || '待ち）' where id = q.id;
      perform approval_task_sync(c.id, v_actor, (st ->> 'label') || 'が済みました。次は「' || (nx ->> 'label') || '」です（まだ確定していません）');
      v_ci := approval_close_info(c.user_id, c.effective_date);
      if v_ci ->> 'message' is not null then v_warn := v_warn || (v_ci ->> 'message'); end if;
      perform set_config('approval.in_act', '', true);
      return jsonb_build_object('ok', true, 'final', false, 'status', 'pending', 'stage_key', nx ->> 'key', 'stage_label', nx ->> 'label',
        'message', (st ->> 'label') || 'を記録しました。「' || (nx ->> 'label') || '」が済むまで、何も変わりません', 'warnings', to_jsonb(v_warn));
    end if;
    -- 最後の段階: 既存の確定処理へ
    if c.request_type = 'wage' then r := approval_finalize_wage(q.id, v_actor, coalesce((v_opts ->> 'force_closed')::boolean, false), v_comment);
    else raise exception 'この種類の申請は、まだ共通の承認に接続していません'; end if;
    if not coalesce((r ->> 'ok')::boolean, false) then
      perform set_config('approval.in_act', '', true);
      return r || jsonb_build_object('final', true, 'status', 'pending');
    end if;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment, detail)
    values (c.id, c.round, c.stage_index, c.stage_key, 'approve', v_actor, v_via, v_comment, case when coalesce((v_opts ->> 'force_closed')::boolean, false) then jsonb_build_object('force_closed', true) end);
    update approval_cases set status = 'approved', closed_at = now(), updated_at = now() where id = c.id;
    perform set_config('approval.in_act', '', true);
    return r || jsonb_build_object('final', true, 'status', 'approved', 'message', '最終承認して反映しました');

  elsif p_action = 'reject' then
    if v_comment is null then raise exception '却下の理由を入れてください'; end if;
    update profile_change_requests set status = 'rejected', reviewed_by = v_actor, reviewed_at = now(), reject_reason = v_comment where id = q.id;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'reject', v_actor, v_via, v_comment);
    update approval_cases set status = 'rejected', closed_at = now(), updated_at = now() where id = c.id;
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'rejected', 'message', '却下しました（何も変わっていません）');

  elsif p_action = 'return' then
    if v_comment is null then raise exception '差し戻しの理由を入れてください'; end if;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'return', v_actor, v_via, v_comment);
    update approval_cases set status = 'returned', stage_due_at = null, remind_count = 0, last_reminded_at = null, updated_at = now() where id = c.id;
    update profile_change_requests set apply_status = 'none', apply_note = '差し戻し中（申請した人の修正待ち）: ' || v_comment where id = q.id;
    perform approval_task_sync(c.id, v_actor, '差し戻しました（申請した人が修正して再申請します）');
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'returned', 'message', '差し戻しました（申請した人が直して再申請できます。何も変わっていません）');

  elsif p_action = 'resubmit' then
    if c.status <> 'returned' then raise exception '再申請できるのは、差し戻された申請だけです'; end if;
    if v_actor is distinct from c.requested_by then raise exception '再申請できるのは、申請した人だけです'; end if;
    v_payload := coalesce(v_opts -> 'payload', q.payload); v_date := coalesce(nullif(v_opts ->> 'effective_date', '')::date, q.effective_date);
    if c.request_type = 'wage' then
      if v_date is null then raise exception '適用開始日を指定してください'; end if;
      if coalesce((v_payload ->> 'wage')::int, 0) <= 0 or (v_payload ->> 'contract_id') is null or (v_payload ->> 'division') is null then raise exception '賃金の内容（契約・給与形態・金額）が足りません'; end if;
      if exists (select 1 from profile_change_requests p where p.id <> q.id and p.user_id = q.user_id and p.field = 'wage' and p.status = 'pending' and p.effective_date = v_date
                 and p.payload ->> 'contract_id' = v_payload ->> 'contract_id' and p.payload ->> 'division' = v_payload ->> 'division' and coalesce(p.payload ->> 'store_id', '') = coalesce(v_payload ->> 'store_id', '')) then
        raise exception '同じ適用開始日の賃金変更がすでに承認待ちです';
      end if;
      select jsonb_build_object('wage', w.wage, 'holiday_wage', w.holiday_wage, 'effective_date', w.effective_date) into v_old from employee_wage_settings w
       where w.user_id = q.user_id and w.contract_id = v_payload ->> 'contract_id' and w.division = (v_payload ->> 'division')::int and coalesce(w.store_id::text, '') = coalesce(v_payload ->> 'store_id', '') and w.effective_date <= v_date
       order by w.effective_date desc limit 1;
    else v_old := q.old_value::jsonb; end if;
    v_before := jsonb_build_object('payload', q.payload, 'effective_date', q.effective_date, 'reason', q.request_reason);
    update profile_change_requests set payload = v_payload, new_value = v_payload::text, old_value = v_old::text, effective_date = v_date,
           request_reason = coalesce(nullif(trim(coalesce(v_opts ->> 'reason', '')), ''), q.request_reason), apply_status = 'none', apply_note = null where id = q.id;
    v_close := case when v_date is not null then (date_trunc('month', v_date) + interval '1 month' - interval '1 day')::date end;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment, detail)
    values (c.id, c.round + 1, 0, c.stages -> 0 ->> 'key', 'resubmit', v_actor, v_via, v_comment,
            jsonb_build_object('before', v_before, 'after', jsonb_build_object('payload', v_payload, 'effective_date', v_date, 'reason', coalesce(nullif(trim(coalesce(v_opts ->> 'reason', '')), ''), q.request_reason))));
    update approval_cases set status = 'pending', round = c.round + 1, resubmit_count = c.resubmit_count + 1, stage_index = 0, stage_key = c.stages -> 0 ->> 'key', effective_date = v_date, close_date = v_close,
           stage_entered_at = now(), stage_due_at = approval_stage_due(c.stages, 0, v_close), remind_count = 0, last_reminded_at = null, updated_at = now() where id = c.id;
    perform approval_task_sync(c.id, v_actor, '修正して再申請されました（最初の段階からやり直します）');
    v_ci := approval_close_info(c.user_id, v_date);
    if v_ci ->> 'message' is not null then v_warn := v_warn || (v_ci ->> 'message'); end if;
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'pending', 'stage_key', c.stages -> 0 ->> 'key', 'stage_label', c.stages -> 0 ->> 'label', 'message', '再申請しました（' || (c.stages -> 0 ->> 'label') || 'からやり直します）', 'warnings', to_jsonb(v_warn));

  elsif p_action = 'cancel' then
    select (u.is_master or u.role in ('CEO', 'HQ')) into v_hq from users u where u.id = v_actor;
    if v_actor is distinct from c.requested_by and not coalesce(v_hq, false) then raise exception '取り下げできるのは、申請した人か本部の人だけです'; end if;
    update profile_change_requests set status = 'cancelled', reviewed_by = v_actor, reviewed_at = now() where id = q.id;
    insert into approval_actions(case_id, round, stage_index, stage_key, action, actor_id, via, comment) values (c.id, c.round, c.stage_index, c.stage_key, 'cancel', v_actor, v_via, v_comment);
    update approval_cases set status = 'cancelled', closed_at = now(), updated_at = now() where id = c.id;
    perform set_config('approval.in_act', '', true);
    return jsonb_build_object('ok', true, 'status', 'cancelled', 'message', '取り下げました');
  end if;
  raise exception '操作の種類が不正です';
end $function$
;
CREATE OR REPLACE FUNCTION public.approval_case_json(p_case uuid, p_viewer uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c approval_cases%rowtype; st jsonb; v_can jsonb; v_route approval_routes%rowtype; v_dead text; v_hq boolean;
begin
  select * into c from approval_cases where id = p_case;
  if c.id is null then return null; end if;
  st := c.stages -> c.stage_index;
  select * into v_route from approval_routes where request_type = c.request_type;
  v_can := case when p_viewer is null then jsonb_build_object('ok', false) else approval_can_act(c.id, p_viewer) end;
  select (u.is_master or u.role in ('CEO', 'HQ')) into v_hq from users u where u.id = p_viewer;
  v_dead := case when c.status <> 'pending' or c.stage_due_at is null then 'none' when now() > c.stage_due_at then 'overdue' when c.stage_due_at - now() < interval '24 hours' then 'soon' else 'ok' end;
  return jsonb_build_object('case_id', c.id, 'request_type', c.request_type, 'type_label', v_route.label, 'source_id', c.source_id,
    'user_id', c.user_id, 'user_name', (select name from users u where u.id = c.user_id),
    'stores', (select string_agg(s.name, '・' order by us.is_primary desc, s.sort_order) from user_stores us join stores s on s.id = us.store_id where us.user_id = c.user_id),
    'requested_by_name', (select name from users u where u.id = c.requested_by), 'requested_at', c.requested_at, 'effective_date', c.effective_date,
    'status', c.status, 'status_label', case c.status when 'pending' then (st ->> 'label') || '待ち' when 'returned' then '差し戻し中（申請した人の修正待ち）' when 'approved' then '承認済み' when 'rejected' then '却下' else '取り下げ' end,
    'stage_index', c.stage_index, 'stage_count', jsonb_array_length(c.stages), 'stage_key', c.stage_key, 'stage_label', st ->> 'label', 'stage_roles', approval_role_label(st -> 'roles'),
    'is_final_stage', c.stage_index = jsonb_array_length(c.stages) - 1,
    'flow', (select jsonb_agg(x ->> 'label' order by o) from jsonb_array_elements(c.stages) with ordinality t(x, o)),
    'stage_entered_at', c.stage_entered_at, 'stage_due_at', c.stage_due_at, 'deadline_state', v_dead,
    'close', case when c.status in ('pending', 'returned') then approval_close_info(c.user_id, c.effective_date, v_route.close_warn_days) else jsonb_build_object('state', 'none') end,
    'round', c.round, 'resubmit_count', c.resubmit_count, 'closed_at', c.closed_at,
    'confirmed_by_name', (select (select name from users u where u.id = a.actor_id) from approval_actions a where a.case_id = c.id and a.round = c.round and a.action = 'confirm' order by a.at desc limit 1),
    'can_act', coalesce((v_can ->> 'ok')::boolean, false), 'cannot_act_reason', v_can ->> 'reason',
    'can_resubmit', c.status = 'returned' and p_viewer is not null and p_viewer = c.requested_by,
    'can_cancel', c.status in ('pending', 'returned') and p_viewer is not null and (p_viewer = c.requested_by or coalesce(v_hq, false)),
    'mine', p_viewer is not null and p_viewer = c.requested_by,
    'history', (select coalesce(jsonb_agg(jsonb_build_object('action', a.action,
                   'action_label', case a.action when 'submit' then '申請' when 'confirm' then (c.stages -> a.stage_index ->> 'label') when 'approve' then (c.stages -> a.stage_index ->> 'label') when 'reject' then '却下'
                                    when 'return' then '差し戻し' when 'resubmit' then '再申請' when 'cancel' then '取り下げ' when 'remind' then 'リマインド' else '自動' end,
                   'stage_label', c.stages -> a.stage_index ->> 'label', 'round', a.round, 'actor_name', (select name from users u where u.id = a.actor_id), 'via', a.via, 'comment', a.comment, 'at', a.at) order by a.at, a.id), '[]'::jsonb)
                from approval_actions a where a.case_id = c.id));
end $function$
;
drop function if exists public.wage_block_corp(uuid, text);
do $t$ declare v_s text; v_s8 text; v_i text; v_res text;
begin
  select v into v_s from _st where k = 'res'; select v into v_s8 from _st where k = 'res8'; select v into v_i from _st where k = 'I1';
  v_res := 'R1=' || case when md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_case_json' and pronamespace = 'public'::regnamespace))) = (select v from _st where k = 'approval_case_json') and md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace))) = (select v from _st where k = 'approval_close_info') and md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_finalize_wage' and pronamespace = 'public'::regnamespace))) = (select v from _st where k = 'approval_finalize_wage') and md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_approval_act_core' and pronamespace = 'public'::regnamespace))) = (select v from _st where k = 'hr_approval_act_core') and md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_request' and pronamespace = 'public'::regnamespace))) = (select v from _st where k = 'hr_pay_change_request') and md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_review' and pronamespace = 'public'::regnamespace))) = (select v from _st where k = 'hr_pay_change_review')
        and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'approval_case_json' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_approval_case_json') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_approval_close_info') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'approval_finalize_wage' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_approval_finalize_wage') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'hr_approval_act_core' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_hr_approval_act_core') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'hr_pay_change_request' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_hr_pay_change_request') and (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = (select oid from pg_proc where proname = 'hr_pay_change_review' and pronamespace = 'public'::regnamespace)) = (select v from _st where k = 'acl_hr_pay_change_review')
        and (select count(*) from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace) = 1
        and not exists (select 1 from pg_proc where proname = 'wage_block_corp' and pronamespace = 'public'::regnamespace)
        and (select count(*)::text from smaregi_contracts) = (select v from _st where k = 'contracts') then 'OK' else 'NG' end;
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S8 と R1 がすべて OK なら合格。I は参考）: % % % I1=外へ送る待ち行の増え(取り消しで消える)=%', v_s, v_s8, v_res, v_i;
end $t$;
