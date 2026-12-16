-- 第1段階の「試験」（1回目）: 上の適用SQLと同じ関数を、1つの取引の中で作り、試験し、最後に必ず例外で止めて全部取り消す。何も残らない。
-- 結果は赤い文章（T1〜T10 がすべて OK なら合格）。この次に、適用SQL（2回目）を流す。
begin;

-- 1. 本人の主店舗の、指定日の時点の会社
create or replace function public.corp_user_main(p_user uuid, p_date date)
returns uuid language sql stable security definer set search_path = public as $$
  select public.store_corporation_on(
    (select us.store_id from user_stores us join stores s on s.id = us.store_id
      where us.user_id = p_user order by us.is_primary desc, s.sort_order limit 1),
    coalesce(p_date, current_date))
$$;

-- 2. 賃金の会社: 契約が渡されたら、そのスマレジ契約の会社だけ（兼務は契約ごとに別。契約の会社が空なら null のまま＝主店舗には落とさない）。
--    契約が渡されないとき（口座など）だけ、本人の主店舗の会社
create or replace function public.corp_wage_target(p_contract text, p_user uuid, p_date date)
returns uuid language sql stable security definer set search_path = public as $$
  select case when p_contract is not null
              then (select c.corporation_id from smaregi_contracts c where c.contract_id = p_contract)
              else public.corp_user_main(p_user, p_date) end
$$;

-- 3. 守り: 会社の指定なし／自分が扱えない会社／賃金の会社が決まらない／賃金の会社と違う、は止める
create or replace function public.corp_wage_guard(p_corp uuid, p_target uuid)
returns void language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corp is null then raise exception '会社を選んでください'; end if;
  if p_corp not in (select public.my_corp_ids()) then raise exception '選んだ会社を扱う権限がありません'; end if;
  if p_target is null then raise exception '賃金の会社を決められません'; end if;
  if p_target <> p_corp then raise exception 'この賃金は、選んだ会社のものではありません'; end if;
end $$;

-- 4. 記録: 呼び先が ok:true を返したときだけ（確定済みで保留 ok:false のときは「承認した」と記録しない）
create or replace function public.corp_log_if_ok(p_result jsonb, p_action text, p_corp uuid, p_target text, p_target_id text, p_detail jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce((p_result ->> 'ok')::boolean, false) then
    perform public.corp_log_event(p_action, p_corp, p_target, p_target_id, coalesce(p_detail, '{}'::jsonb));
  end if;
end $$;

-- 5. 会社つきの窓口（5つ）。会社が最初の引数・必須。
create or replace function public.hr_save_wage_c(
  p_corp uuid, p_user uuid, p_contract text, p_division integer, p_store uuid, p_wage integer, p_holiday integer, p_date date, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  perform public.corp_wage_guard(p_corp, public.corp_wage_target(p_contract, p_user, p_date));
  r := public.hr_save_wage(p_user, p_contract, p_division, p_store, p_wage, p_holiday, p_date, p_actor);
  perform public.corp_log_if_ok(r, 'wage.save', p_corp, 'wage', r ->> 'id', jsonb_build_object('division', p_division));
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
  perform public.corp_log_if_ok(r, case when p_kind = 'wage' then 'wage.change_request' else 'bank.change_request' end, p_corp, p_kind, r ->> 'request_id', '{}'::jsonb);
  return r;
end $$;

create or replace function public.hr_pay_change_review_c(
  p_corp uuid, p_request uuid, p_approve boolean, p_reason text default null, p_actor uuid default null, p_force_closed boolean default false, p_year_month text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; q profile_change_requests%rowtype; v_target uuid; v_prefix text;
begin
  select * into q from profile_change_requests where id = p_request;
  if q.id is null then raise exception '対象の申請が見つかりません'; end if;
  if q.field = 'wage' then
    v_target := public.corp_wage_target(q.payload ->> 'contract_id', q.user_id, q.effective_date);
    v_prefix := 'wage';
  else
    v_target := public.corp_user_main(q.user_id, current_date);
    v_prefix := 'bank';
  end if;
  perform public.corp_wage_guard(p_corp, v_target);
  r := public.hr_pay_change_review(p_request, p_approve, p_reason, p_actor, p_force_closed, p_year_month);
  perform public.corp_log_if_ok(r, v_prefix || case when p_approve then '.change_approve' else '.change_reject' end, p_corp, q.field, p_request::text, '{}'::jsonb);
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
  perform public.corp_log_if_ok(r, 'wage.external_import', p_corp, 'wage_external', p_id::text, '{}'::jsonb);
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
  perform public.corp_log_if_ok(r, 'wage.fixed_ot', p_corp, 'wage', p_id::text, jsonb_build_object('state', p_state));
  return r;
end $$;

-- 6. 実行権（Supabase の既定で anon・authenticated・service_role に付くので、すべて明示的に外してから必要なものだけ付ける）
--    内部の関数4つ: だれにも与えない（窓口の中＝定義者の権限からだけ使う）
revoke all on function public.corp_user_main(uuid, date), public.corp_wage_target(text, uuid, date), public.corp_wage_guard(uuid, uuid),
  public.corp_log_if_ok(jsonb, text, uuid, text, text, jsonb) from public, anon, authenticated, service_role;
--    窓口5つ: ログイン済みの人だけ
revoke all on function public.hr_save_wage_c(uuid, uuid, text, integer, uuid, integer, integer, date, uuid) from public, anon, authenticated, service_role;
revoke all on function public.hr_pay_change_request_c(uuid, uuid, text, jsonb, date, text, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.hr_pay_change_review_c(uuid, uuid, boolean, text, uuid, boolean, text) from public, anon, authenticated, service_role;
revoke all on function public.hr_wage_external_request_c(uuid, uuid, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.hr_set_fixed_ot_c(uuid, uuid, text, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.hr_save_wage_c(uuid, uuid, text, integer, uuid, integer, integer, date, uuid) to authenticated;
grant execute on function public.hr_pay_change_request_c(uuid, uuid, text, jsonb, date, text, text, uuid) to authenticated;
grant execute on function public.hr_pay_change_review_c(uuid, uuid, boolean, text, uuid, boolean, text) to authenticated;
grant execute on function public.hr_wage_external_request_c(uuid, uuid, text, uuid) to authenticated;
grant execute on function public.hr_set_fixed_ot_c(uuid, uuid, text, integer, integer) to authenticated;

-- 7. 守りの確認: 実行権が上のとおりでなければ、全体を元に戻す
do $$
declare r record; n int := 0;
begin
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('corp_user_main','corp_wage_target','corp_wage_guard','corp_log_if_ok') loop
    if has_function_privilege('anon', r.oid, 'execute') or has_function_privilege('authenticated', r.oid, 'execute')
       or has_function_privilege('service_role', r.oid, 'execute') then
      raise exception '内部の関数 % にだれかの実行権があります。全体を元に戻します', r.proname;
    end if;
  end loop;
  for r in select p.oid, p.proname from pg_proc p join pg_namespace pn on pn.oid = p.pronamespace
            where pn.nspname = 'public' and p.proname in ('hr_save_wage_c','hr_pay_change_request_c','hr_pay_change_review_c','hr_wage_external_request_c','hr_set_fixed_ot_c') loop
    n := n + 1;
    if has_function_privilege('anon', r.oid, 'execute') or has_function_privilege('service_role', r.oid, 'execute')
       or not has_function_privilege('authenticated', r.oid, 'execute') then
      raise exception '窓口 % の実行権が想定と違います。全体を元に戻します', r.proname;
    end if;
  end loop;
  if n <> 5 then raise exception '会社つきの窓口が5つそろっていません。全体を元に戻します'; end if;
end $$;

-- 試験（取り消す前提）: 上で作った関数を使い、社長（有効なCEO）として確かめる。最後に必ず例外で止まり、全部元に戻る。
do $$
declare
  v_ceo uuid; v_a uuid; v_b uuid; v_ca text; v_cb text; v_res text := ''; v_ok boolean; v_n0 bigint; v_n1 bigint; v_n2 bigint;
begin
  select id into v_ceo from users where role = 'CEO' and is_active;
  if v_ceo is null then raise exception '試験できません（有効な社長が見つかりません）'; end if;
  perform set_config('request.jwt.claim.sub', v_ceo::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_ceo::text, 'role', 'authenticated')::text, true);
  select contract_id, corporation_id into v_ca, v_a from smaregi_contracts where is_active order by contract_id limit 1;
  select contract_id, corporation_id into v_cb, v_b from smaregi_contracts where is_active and corporation_id <> v_a order by contract_id limit 1;
  if v_b is null then raise exception '試験できません（会社の違う契約が2つ見つかりません）'; end if;

  v_ok := false; begin perform corp_wage_guard(null, v_a); exception when others then v_ok := sqlerrm like '%会社を選んでください%'; end;
  v_res := v_res || 'T1=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_wage_guard(gen_random_uuid(), v_a); exception when others then v_ok := sqlerrm like '%権限がありません%'; end;
  v_res := v_res || 'T2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform corp_wage_guard(v_a, corp_wage_target(v_cb, null, current_date)); exception when others then v_ok := sqlerrm like '%選んだ会社のものではありません%'; end;
  v_res := v_res || 'T3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_ok := true; begin perform corp_wage_guard(v_a, corp_wage_target(v_ca, null, current_date)); exception when others then v_ok := false; end;
  v_res := v_res || 'T4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  v_res := v_res || 'T5=' || case when corp_wage_target(v_ca, null, current_date) = v_a and corp_wage_target(v_cb, null, current_date) = v_b then 'OK' else 'NG' end || ' ';
  v_ok := false; begin perform hr_pay_change_request_c(v_a, v_ceo, 'wage', jsonb_build_object('contract_id', v_cb, 'division', 0, 'wage', 1000), current_date); exception when others then v_ok := sqlerrm like '%選んだ会社のものではありません%'; end;
  v_res := v_res || 'T6=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T7 賃金の会社が決まらない（契約が渡されたが契約の会社が空）→ 主店舗に落とさず止まる（この更新は最後に取り消される）
  update smaregi_contracts set corporation_id = null where contract_id = v_ca;
  v_ok := false; begin perform corp_wage_guard(v_a, corp_wage_target(v_ca, v_ceo, current_date)); exception when others then v_ok := sqlerrm like '%賃金の会社を決められません%'; end;
  v_res := v_res || 'T7=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T8 存在しない契約 → 止まる
  v_ok := false; begin perform corp_wage_guard(v_a, corp_wage_target('__none__', v_ceo, current_date)); exception when others then v_ok := sqlerrm like '%賃金の会社を決められません%'; end;
  v_res := v_res || 'T8=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T9 記録は ok:true のときだけ（ok:false・ok なしは記録しない）
  select count(*) into v_n0 from corp_activity_log where action = 'wage.test_marker';
  perform corp_log_if_ok('{"ok": false, "blocked": "finalized"}'::jsonb, 'wage.test_marker', v_b, 'test', null, '{}'::jsonb);
  perform corp_log_if_ok('{}'::jsonb, 'wage.test_marker', v_b, 'test', null, '{}'::jsonb);
  select count(*) into v_n1 from corp_activity_log where action = 'wage.test_marker';
  perform corp_log_if_ok('{"ok": true}'::jsonb, 'wage.test_marker', v_b, 'test', null, '{}'::jsonb);
  select count(*) into v_n2 from corp_activity_log where action = 'wage.test_marker';
  v_res := v_res || 'T9=' || case when v_n1 = v_n0 and v_n2 = v_n0 + 1 then 'OK' else 'NG' end || ' ';
  -- T10 内部の関数は、ログイン済みの人（authenticated）から呼べない
  v_ok := not has_function_privilege('authenticated', 'public.corp_wage_guard(uuid, uuid)', 'execute')
      and not has_function_privilege('authenticated', 'public.corp_wage_target(text, uuid, date)', 'execute')
      and not has_function_privilege('authenticated', 'public.corp_user_main(uuid, date)', 'execute');
  v_res := v_res || 'T10=' || case when v_ok then 'OK' else 'NG' end || ' ';

  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています）: %', v_res;
end $$;
