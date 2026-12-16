-- 賃金の会社つき窓口（第1段階）の試験。何も残らない: 最後に必ず例外で止まり、全部元に戻る（結果は赤い文章に出る）。
-- 社長（有効なCEO）として、守りの関数が正しく止める/通すかを確かめる。実データ（氏名・ID・金額）は出さない。
do $$
declare
  v_ceo uuid; v_a uuid; v_b uuid; v_ca text; v_cb text; v_res text := ''; v_ok boolean;
begin
  select id into v_ceo from users where role = 'CEO' and is_active;
  if v_ceo is null then raise exception '試験できません（有効な社長が見つかりません）'; end if;
  perform set_config('request.jwt.claim.sub', v_ceo::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_ceo::text, 'role', 'authenticated')::text, true);
  -- 契約が2つ（別の会社）あることを使う
  select contract_id, corporation_id into v_ca, v_a from smaregi_contracts where is_active order by contract_id limit 1;
  select contract_id, corporation_id into v_cb, v_b from smaregi_contracts where is_active and corporation_id <> v_a order by contract_id limit 1;
  if v_b is null then raise exception '試験できません（会社の違う契約が2つ見つかりません）'; end if;

  -- T1 会社の指定なし → 止まる
  v_ok := false; begin perform corp_wage_guard(null, v_a); exception when others then v_ok := sqlerrm like '%会社を選んでください%'; end;
  v_res := v_res || 'T1=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T2 扱えない会社（存在しない会社）→ 止まる
  v_ok := false; begin perform corp_wage_guard(gen_random_uuid(), null); exception when others then v_ok := sqlerrm like '%権限がありません%'; end;
  v_res := v_res || 'T2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T3 賃金の会社と違う会社 → 止まる
  v_ok := false; begin perform corp_wage_guard(v_a, corp_wage_target(v_cb, null, current_date)); exception when others then v_ok := sqlerrm like '%選んだ会社のものではありません%'; end;
  v_res := v_res || 'T3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T4 同じ会社 → 通る
  v_ok := true; begin perform corp_wage_guard(v_a, corp_wage_target(v_ca, null, current_date)); exception when others then v_ok := false; end;
  v_res := v_res || 'T4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- T5 契約の会社が引けている
  v_res := v_res || 'T5=' || case when corp_wage_target(v_ca, null, current_date) = v_a and corp_wage_target(v_cb, null, current_date) = v_b then 'OK' else 'NG' end || ' ';
  -- T6 窓口（会社が違う）→ 何も書かずに止まる（賃金の行は存在しない id でも、会社の確認より前に「見つかりません」で止まるので、申請の窓口で確認）
  v_ok := false; begin perform hr_pay_change_request_c(v_a, v_ceo, 'wage', jsonb_build_object('contract_id', v_cb, 'division', 0, 'wage', 1000), current_date); exception when others then v_ok := sqlerrm like '%選んだ会社のものではありません%'; end;
  v_res := v_res || 'T6=' || case when v_ok then 'OK' else 'NG' end || ' ';

  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています）: %', v_res;
end $$;
