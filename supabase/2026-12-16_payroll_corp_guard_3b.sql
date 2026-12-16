-- 24番 D① 第3段階 3b（人指定の書き込み 3本＋現金手渡し 2本）: 法人の確認と記録  2026-12-16 担当D  ※下書き・未適用（司令塔の確認 → 社長の OK の後に適用）
-- 対象: payroll_payment_change／payroll_bank_account_delete／payroll_month_payment_correct／cash_handoff_complete／cash_handoff_cancel
-- 方式は 3a と同じ: 元の関数を __impl に改名（画面・匿名から呼べない）→ 同じ名前・引数・戻り値の「入口」が
--   法人の確認 → 元の処理 → 成功したら記録（payroll_corp_log・操作/法人/年月のみ）。元の中身は無変更。
-- 法人の決め方（司令塔の決定）: 「その人のその月の給与の法人（スマレジ給与の取り込みの契約→法人）のうち、1つでも操作者が扱えればよい」。
--   その月の給与が無い人は、いま有効な契約（employee_smaregi_links）の法人。どちらも無ければ、いちばん新しい給与の月の法人。それも無ければ「法人が分からない」で止める。
--   現金手渡しは、上に加えて、記録の契約の法人（無指定なら既定の契約）も数える（記録の法人が給与の法人から漏れて止まるのを防ぐ）。
-- 会社ごとに口座を分けるのは将来の課題（今は人の口座は法人をまたいで1つ。口座の削除は「その人の給与の法人のどれか」を扱える人が触れる）。
-- ・サーバーの自動処理（サービス鍵・操作者なし）は従来どおり通る。サーバーが操作者（p_actor）を渡したときは、その人で確認する（入口は p_actor を持たないので、いまは使われない）。
-- ・【記録のみ → 止める の2段階】payroll_corp_guard_3b_enforce() が false の間は「止めない」: 扱えない操作も通し、corp_activity_log に
--   「<操作>.would_block」（操作者・その人の法人・年月だけ）を残す。1週間見て問題がなければ、_ENFORCE.sql（この関数を true に置き換えるだけ）で止める。
--   戻すときも、_ENFORCE_ROLLBACK.sql（false に戻すだけ）で記録のみに戻せる。
-- ・hq_check_payroll_task_item の 'cash' は確認しない（3a のまま）。現金手渡しの完了から内部で呼ばれ、入口がすでに確認済みのため。
begin;

-- 0) 切り替え（記録のみ=false／止める=true）
create or replace function public.payroll_corp_guard_3b_enforce() returns boolean language sql stable set search_path = public as $$ select false $$;
revoke all on function public.payroll_corp_guard_3b_enforce() from public, anon, authenticated;
grant execute on function public.payroll_corp_guard_3b_enforce() to service_role;

-- 1) その人の給与の法人（配列）。確認はしない・書き込まない
create or replace function public.payroll_person_corps(p_user uuid, p_ym text default null) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select array_agg(distinct sc.corporation_id) from public.sf_payroll_sync sp join public.smaregi_contracts sc on sc.contract_id = sp.contract_id
      where sp.user_id = p_user and sp.year_month = p_ym and sc.corporation_id is not null),
    (select array_agg(distinct sc.corporation_id) from public.employee_smaregi_links l join public.smaregi_contracts sc on sc.contract_id = l.contract_id
      where l.user_id = p_user and l.effective_from <= current_date and (l.effective_to is null or l.effective_to >= current_date) and sc.corporation_id is not null),
    (select array_agg(distinct sc.corporation_id) from public.sf_payroll_sync sp join public.smaregi_contracts sc on sc.contract_id = sp.contract_id
      where sp.user_id = p_user and sc.corporation_id is not null
        and sp.year_month = (select max(x.year_month) from public.sf_payroll_sync x where x.user_id = p_user)),
    '{}'::uuid[]) $$;
revoke all on function public.payroll_person_corps(uuid, text) from public, anon, authenticated;
grant execute on function public.payroll_person_corps(uuid, text) to service_role;

-- 現金手渡し: その人の給与の法人＋記録の契約の法人
create or replace function public.payroll_cash_corps(p_user uuid, p_ym text, p_contract text) returns uuid[]
language sql stable security definer set search_path = public as $$
  select coalesce(array(select distinct c from unnest(
      public.payroll_person_corps(p_user, p_ym)
      || coalesce(array(select sc.corporation_id from public.smaregi_contracts sc
                         where sc.contract_id = coalesce(p_contract, (select d.contract_id from public.smaregi_contracts d where d.is_default limit 1)) and sc.corporation_id is not null), '{}'::uuid[])
    ) c), '{}'::uuid[]) $$;
revoke all on function public.payroll_cash_corps(uuid, text, text) from public, anon, authenticated;
grant execute on function public.payroll_cash_corps(uuid, text, text) to service_role;

-- 2) 確認（法人のうち1つでも扱えればよい）。戻り値: {"uid": 操作者(自動処理はnull), "corp": 記録に使う法人}
create or replace function public.payroll_corp_gate_any(p_corps uuid[], p_action text, p_ym text default null, p_actor uuid default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare v_uid uuid := auth.uid(); v_ok uuid;
begin
  if v_uid is null then
    if not public.onboarding_is_service() then raise exception '認証が必要です'; end if;
    if p_actor is null then return jsonb_build_object('uid', null, 'corp', null); end if;   -- サーバーの自動処理（操作者の指定なし）は今までどおり
    v_uid := p_actor;
  end if;
  if p_corps is null or cardinality(p_corps) = 0 then
    if public.payroll_corp_guard_3b_enforce() then raise exception 'この人の給与の法人が分からないため、操作できません（本部へ連絡してください）'; end if;
    insert into public.corp_activity_log(user_id, action, corporation_id, target, target_id, detail)
    values (v_uid, p_action || '.would_block', null, 'payroll_month', p_ym, jsonb_build_object('reason', 'corp_unknown'));
    return jsonb_build_object('uid', v_uid, 'corp', null);
  end if;
  select c into v_ok from unnest(p_corps) c
   where exists (select 1 from public.user_corporations uc where uc.user_id = v_uid and uc.corporation_id = c
                   and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date))
   limit 1;
  if v_ok is null then
    if public.payroll_corp_guard_3b_enforce() then raise exception 'この人の給与の法人は扱えません'; end if;
    insert into public.corp_activity_log(user_id, action, corporation_id, target, target_id, detail)
    values (v_uid, p_action || '.would_block', p_corps[1], 'payroll_month', p_ym, jsonb_build_object('reason', 'corp_not_allowed'));
    return jsonb_build_object('uid', v_uid, 'corp', p_corps[1]);
  end if;
  return jsonb_build_object('uid', v_uid, 'corp', v_ok);
end $$;
revoke all on function public.payroll_corp_gate_any(uuid[], text, text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_corp_gate_any(uuid[], text, text, uuid) to service_role;

-- 3) 元の関数を改名して画面から隠す
alter function public.payroll_payment_change(uuid, text, text, boolean, text) rename to payroll_payment_change__impl;
revoke all on function public.payroll_payment_change__impl(uuid, text, text, boolean, text) from public, anon, authenticated;
alter function public.payroll_bank_account_delete(uuid, text) rename to payroll_bank_account_delete__impl;
revoke all on function public.payroll_bank_account_delete__impl(uuid, text) from public, anon, authenticated;
alter function public.payroll_month_payment_correct(uuid, text, text, text) rename to payroll_month_payment_correct__impl;
revoke all on function public.payroll_month_payment_correct__impl(uuid, text, text, text) from public, anon, authenticated;
alter function public.cash_handoff_complete(uuid, text, text) rename to cash_handoff_complete__impl;
revoke all on function public.cash_handoff_complete__impl(uuid, text, text) from public, anon, authenticated;
alter function public.cash_handoff_cancel(uuid, text, text, text, jsonb, boolean) rename to cash_handoff_cancel__impl;
revoke all on function public.cash_handoff_cancel__impl(uuid, text, text, text, jsonb, boolean) from public, anon, authenticated;

-- 4) 入口（同じ名前・同じ引数・同じ戻り値）
create or replace function public.payroll_payment_change(p_user uuid, p_year_month text, p_method text, p_set_default boolean default true, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g jsonb; r jsonb;
begin
  g := public.payroll_corp_gate_any(public.payroll_person_corps(p_user, p_year_month), 'payroll.payment_change', p_year_month);
  r := public.payroll_payment_change__impl(p_user, p_year_month, p_method, p_set_default, p_reason);
  if coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log((g ->> 'uid')::uuid, (g ->> 'corp')::uuid, 'payroll.payment_change', p_year_month); end if;
  return r;
end $$;

create or replace function public.payroll_bank_account_delete(p_user uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g jsonb; r jsonb;
begin
  g := public.payroll_corp_gate_any(public.payroll_person_corps(p_user, null), 'payroll.bank_account_delete', null);
  r := public.payroll_bank_account_delete__impl(p_user, p_reason);
  if coalesce(r ->> 'ok', 'true') <> 'false' and coalesce(r ->> 'unchanged', 'false') <> 'true' then perform public.payroll_corp_log((g ->> 'uid')::uuid, (g ->> 'corp')::uuid, 'payroll.bank_account_delete', null); end if;
  return r;
end $$;

create or replace function public.payroll_month_payment_correct(p_user uuid, p_year_month text, p_method text, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g jsonb; r jsonb;
begin
  g := public.payroll_corp_gate_any(public.payroll_person_corps(p_user, p_year_month), 'payroll.month_payment_correct', p_year_month);
  r := public.payroll_month_payment_correct__impl(p_user, p_year_month, p_method, p_reason);
  if coalesce(r ->> 'ok', 'true') <> 'false' and coalesce(r ->> 'unchanged', 'false') <> 'true' then perform public.payroll_corp_log((g ->> 'uid')::uuid, (g ->> 'corp')::uuid, 'payroll.month_payment_correct', p_year_month); end if;
  return r;
end $$;

create or replace function public.cash_handoff_complete(p_user_id uuid, p_year_month text, p_contract_id text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g jsonb; r jsonb;
begin
  g := public.payroll_corp_gate_any(public.payroll_cash_corps(p_user_id, p_year_month, p_contract_id), 'payroll.cash_handoff_complete', p_year_month);
  r := public.cash_handoff_complete__impl(p_user_id, p_year_month, p_contract_id);
  if coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log((g ->> 'uid')::uuid, (g ->> 'corp')::uuid, 'payroll.cash_handoff_complete', p_year_month); end if;
  return r;
end $$;

create or replace function public.cash_handoff_cancel(p_user_id uuid, p_year_month text, p_contract_id text default null, p_reason text default null, p_archived jsonb default '{}'::jsonb, p_reset_paid boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare g jsonb; r jsonb;
begin
  g := public.payroll_corp_gate_any(public.payroll_cash_corps(p_user_id, p_year_month, p_contract_id), 'payroll.cash_handoff_cancel', p_year_month);
  r := public.cash_handoff_cancel__impl(p_user_id, p_year_month, p_contract_id, p_reason, p_archived, p_reset_paid);
  if coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log((g ->> 'uid')::uuid, (g ->> 'corp')::uuid, 'payroll.cash_handoff_cancel', p_year_month); end if;
  return r;
end $$;

-- 5) 実行権: 元の関数と同じ（ログイン中のユーザー・サーバー）。匿名は不可
revoke all on function public.payroll_payment_change(uuid, text, text, boolean, text) from public, anon;
grant execute on function public.payroll_payment_change(uuid, text, text, boolean, text) to authenticated, service_role;
revoke all on function public.payroll_bank_account_delete(uuid, text) from public, anon;
grant execute on function public.payroll_bank_account_delete(uuid, text) to authenticated, service_role;
revoke all on function public.payroll_month_payment_correct(uuid, text, text, text) from public, anon;
grant execute on function public.payroll_month_payment_correct(uuid, text, text, text) to authenticated, service_role;
revoke all on function public.cash_handoff_complete(uuid, text, text) from public, anon;
grant execute on function public.cash_handoff_complete(uuid, text, text) to authenticated, service_role;
revoke all on function public.cash_handoff_cancel(uuid, text, text, text, jsonb, boolean) from public, anon;
grant execute on function public.cash_handoff_cancel(uuid, text, text, text, jsonb, boolean) to authenticated, service_role;

commit;
