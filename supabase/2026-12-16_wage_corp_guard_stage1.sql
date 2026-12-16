-- =============================================================
-- 賃金の入口を「選んだ会社」で守る（24番① 担当B・第1段階）  2026-12-16
--   計画: docs/計画_賃金の画面を選んだ会社で絞る_担当B_2026-12-16.md
-- やること（追加だけ・今ある関数と画面の動きは一切変えない）:
--   ・賃金の会社を決める小さな関数 corp_wage_target / corp_user_main
--   ・守りの関数 corp_wage_guard（会社の指定が無い・扱えない会社・賃金の会社と違う、のときに止める）
--   ・5つの入口の「会社つきの窓口」を新しい名前（末尾 _c）で追加。会社(p_corp)が最初の引数・必須。
--       hr_save_wage_c / hr_pay_change_request_c / hr_pay_change_review_c / hr_wage_external_request_c / hr_set_fixed_ot_c
--     中身は、守り → 今ある関数をそのまま呼ぶ → corp_log_event で記録（個人名・口座・金額は入れない）。
--   ・今ある5つの関数（hr_save_wage など）には触らない。画面を1つずつ新しい窓口へ切り替え、最後に
--     今の関数をログイン済みの人から呼べなくする（別の段階・別の社長OK）。サーバー経由（Slack など）は今のまま。
-- 守りの確認: 末尾で、新しい関数に anon/PUBLIC の実行権が無いことを確かめ、あれば例外で全体を元に戻す。
-- 戻し方: 2026-12-16_wage_corp_guard_stage1_ROLLBACK.sql（新しい関数を消すだけ）。
-- 実データ（氏名・ID・金額）はこのSQLに書かない。
-- =============================================================
begin;

-- 1. 本人の主店舗の、指定日の時点の会社
create or replace function public.corp_user_main(p_user uuid, p_date date)
returns uuid language sql stable security definer set search_path = public as $$
  select public.store_corporation_on(
    (select us.store_id from user_stores us join stores s on s.id = us.store_id
      where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1),
    coalesce(p_date, current_date))
$$;

-- 2. 賃金の会社: スマレジ契約の会社（兼務の人は契約ごとに別）。契約から決まらないときは本人の主店舗の会社
create or replace function public.corp_wage_target(p_contract text, p_user uuid, p_date date)
returns uuid language sql stable security definer set search_path = public as $$
  select coalesce(
    (select c.corporation_id from smaregi_contracts c where c.contract_id = p_contract),
    public.corp_user_main(p_user, p_date))
$$;

-- 3. 守り: 会社の指定が無い／自分が扱えない会社／対象の会社と違う、は止める
create or replace function public.corp_wage_guard(p_corp uuid, p_target uuid)
returns void language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corp is null then raise exception '会社を選んでください'; end if;
  if p_corp not in (select public.my_corp_ids()) then raise exception '選んだ会社を扱う権限がありません'; end if;
  if p_target is not null and p_target <> p_corp then raise exception 'この賃金は、選んだ会社のものではありません'; end if;
end $$;

-- 4. 会社つきの窓口（5つ）。会社が最初の引数・必須。
create or replace function public.hr_save_wage_c(
  p_corp uuid, p_user uuid, p_contract text, p_division integer, p_store uuid, p_wage integer, p_holiday integer, p_date date, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  perform public.corp_wage_guard(p_corp, public.corp_wage_target(p_contract, p_user, p_date));
  r := public.hr_save_wage(p_user, p_contract, p_division, p_store, p_wage, p_holiday, p_date, p_actor);
  perform public.corp_log_event('wage.save', p_corp, 'wage', null, jsonb_build_object('division', p_division));
  return r;
end $$;

create or replace function public.hr_pay_change_request_c(
  p_corp uuid, p_user uuid, p_kind text, p_payload jsonb, p_effective_date date default null, p_year_month text default null, p_reason text default null, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; v_target uuid;
begin
  if p_kind = 'wage' then
    v_target := public.corp_wage_target(p_payload ->> 'contract_id', p_user, p_effective_date);
  else
    v_target := public.corp_user_main(p_user, current_date);   -- 口座の変更: 本人の主店舗の会社
  end if;
  perform public.corp_wage_guard(p_corp, v_target);
  r := public.hr_pay_change_request(p_user, p_kind, p_payload, p_effective_date, p_year_month, p_reason, p_actor);
  perform public.corp_log_event(case when p_kind = 'wage' then 'wage.change_request' else 'bank.change_request' end, p_corp, p_kind, null, '{}'::jsonb);
  return r;
end $$;

create or replace function public.hr_pay_change_review_c(
  p_corp uuid, p_request uuid, p_approve boolean, p_reason text default null, p_actor uuid default null, p_force_closed boolean default false, p_year_month text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; q profile_change_requests%rowtype; v_target uuid;
begin
  select * into q from profile_change_requests where id = p_request;
  if q.id is null then raise exception '対象の申請が見つかりません'; end if;
  if q.field = 'wage' then
    v_target := public.corp_wage_target(q.payload ->> 'contract_id', q.user_id, q.effective_date);
  else
    v_target := public.corp_user_main(q.user_id, current_date);
  end if;
  perform public.corp_wage_guard(p_corp, v_target);
  r := public.hr_pay_change_review(p_request, p_approve, p_reason, p_actor, p_force_closed, p_year_month);
  perform public.corp_log_event(case when p_approve then 'wage.change_approve' else 'wage.change_reject' end, p_corp, q.field, p_request::text, '{}'::jsonb);
  return r;
end $$;

create or replace function public.hr_wage_external_request_c(
  p_corp uuid, p_id uuid, p_reason text default null, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; e wage_external_changes%rowtype;
begin
  select * into e from wage_external_changes where id = p_id;
  if e.id is null then raise exception '対象が見つかりません'; end if;
  perform public.corp_wage_guard(p_corp, public.corp_wage_target(e.contract_id, e.user_id, e.effective_date));
  r := public.hr_wage_external_request(p_id, p_reason, p_actor);
  perform public.corp_log_event('wage.external_import', p_corp, 'wage_external', p_id::text, '{}'::jsonb);
  return r;
end $$;

create or replace function public.hr_set_fixed_ot_c(
  p_corp uuid, p_id uuid, p_state text, p_amount integer default null, p_minutes integer default 2700)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; w employee_wage_settings%rowtype;
begin
  select * into w from employee_wage_settings where id = p_id;
  if w.id is null then raise exception '賃金の行が見つかりません'; end if;
  perform public.corp_wage_guard(p_corp, public.corp_wage_target(w.contract_id, w.user_id, w.effective_date));
  r := public.hr_set_fixed_ot(p_id, p_state, p_amount, p_minutes);
  perform public.corp_log_event('wage.fixed_ot', p_corp, 'wage', p_id::text, jsonb_build_object('state', p_state));
  return r;
end $$;

-- 5. 実行権: ログイン済みの人とサーバーだけ（anon・PUBLIC には与えない）
revoke all on function public.corp_user_main(uuid, date), public.corp_wage_target(text, uuid, date), public.corp_wage_guard(uuid, uuid) from public, anon;
grant execute on function public.corp_user_main(uuid, date), public.corp_wage_target(text, uuid, date), public.corp_wage_guard(uuid, uuid) to authenticated, service_role;
revoke all on function public.hr_save_wage_c(uuid, uuid, text, integer, uuid, integer, integer, date, uuid) from public, anon;
revoke all on function public.hr_pay_change_request_c(uuid, uuid, text, jsonb, date, text, text, uuid) from public, anon;
revoke all on function public.hr_pay_change_review_c(uuid, uuid, boolean, text, uuid, boolean, text) from public, anon;
revoke all on function public.hr_wage_external_request_c(uuid, uuid, text, uuid) from public, anon;
revoke all on function public.hr_set_fixed_ot_c(uuid, uuid, text, integer, integer) from public, anon;
grant execute on function public.hr_save_wage_c(uuid, uuid, text, integer, uuid, integer, integer, date, uuid) to authenticated, service_role;
grant execute on function public.hr_pay_change_request_c(uuid, uuid, text, jsonb, date, text, text, uuid) to authenticated, service_role;
grant execute on function public.hr_pay_change_review_c(uuid, uuid, boolean, text, uuid, boolean, text) to authenticated, service_role;
grant execute on function public.hr_wage_external_request_c(uuid, uuid, text, uuid) to authenticated, service_role;
grant execute on function public.hr_set_fixed_ot_c(uuid, uuid, text, integer, integer) to authenticated, service_role;

-- 6. 守りの確認: 新しい関数に anon / PUBLIC の実行権があれば、全体を元に戻す
do $$
declare r record;
begin
  for r in select p.oid, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('corp_user_main','corp_wage_target','corp_wage_guard',
              'hr_save_wage_c','hr_pay_change_request_c','hr_pay_change_review_c','hr_wage_external_request_c','hr_set_fixed_ot_c') loop
    if has_function_privilege('anon', r.oid, 'execute') then
      raise exception '関数 % に anon の実行権があります。全体を元に戻します', r.proname;
    end if;
  end loop;
  if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname in ('hr_save_wage_c','hr_pay_change_request_c','hr_pay_change_review_c','hr_wage_external_request_c','hr_set_fixed_ot_c')) <> 5 then
    raise exception '会社つきの窓口が5つそろっていません。全体を元に戻します';
  end if;
end $$;

commit;
