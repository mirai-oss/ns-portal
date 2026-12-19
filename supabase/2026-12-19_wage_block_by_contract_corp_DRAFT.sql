begin;
-- 【下書き・未適用】賃金変更が「給与の確定済み」で止まる法人を、本人の主な所属店の法人ではなく、その賃金の契約（スマレジ）の法人で決める（2026-12-19・担当B）
-- 変えるもの: 補助関数 wage_block_corp を足し、hr_pay_change_request / hr_pay_change_review / approval_finalize_wage の「法人を取る1行」だけを置き換える。
-- 変えないもの: approval_close_info（画面の注意表示用・契約が分からない呼び出しのため。別の案で扱う）、ほかの行は1文字も変えない。
-- 効き方: 契約に法人がある → その法人の確定で止まる／契約に法人が無い・見つからない → これまでどおり主な所属店の法人（それも無ければ、どの法人の確定でも止まる＝従来どおり）。
do $g$
begin
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_request' and pronamespace = 'public'::regnamespace))) <> 'fa11e5fe96b26359d53d6599ce17862d' and md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_request' and pronamespace = 'public'::regnamespace))) <> '675b448d7e1ff49d8eea0b9032e3a463' then raise exception '前提が違います: hr_pay_change_request の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_review' and pronamespace = 'public'::regnamespace))) <> 'c654c3bed4b2e28cde4f315516c65d0a' and md5(pg_get_functiondef((select oid from pg_proc where proname = 'hr_pay_change_review' and pronamespace = 'public'::regnamespace))) <> '265b90b22cc0da41597f5450748409ac' then raise exception '前提が違います: hr_pay_change_review の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_finalize_wage' and pronamespace = 'public'::regnamespace))) <> '26ae52f61ef99e713feabe425ff614f4' and md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_finalize_wage' and pronamespace = 'public'::regnamespace))) <> 'fa237d4abc770d83a344f874187ae2c9' then raise exception '前提が違います: approval_finalize_wage の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace))) <> 'b5ef92aad6b90f1c7f54775df11d95fb' and md5(pg_get_functiondef((select oid from pg_proc where proname = 'approval_close_info' and pronamespace = 'public'::regnamespace))) <> '87d12d210352232c6107bddae05a6a71' then raise exception '前提が違います: approval_close_info の中身が想定と違います（誰かが直したあとです。この下書きは使わず作り直します）'; end if;
  if exists (select 1 from pg_proc where proname = 'wage_block_corp' and pronamespace = 'public'::regnamespace) then raise exception '前提が違います: wage_block_corp がすでにあります'; end if;
end $g$;
create or replace function public.wage_block_corp(p_user uuid, p_contract_id text)
 returns uuid language sql stable security definer set search_path to 'public' as $f$
  -- 賃金変更が「給与の確定済み」で止まるかを決める法人: その契約（スマレジ）の法人。契約に法人が無い・契約が見つからないときは、これまでどおり本人の主な所属店の法人。
  select coalesce(
    (select sc.corporation_id from public.smaregi_contracts sc where sc.contract_id = p_contract_id),
    (select s.corporation_id from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1))
$f$;
revoke all on function public.wage_block_corp(uuid, text) from public, anon, authenticated;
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
end $function$;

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
end $function$;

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
end $function$;
commit;
