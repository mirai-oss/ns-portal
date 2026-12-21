-- 店舗追加フォーム × 精算書の設定【試験の文・下書き・未実行】（担当F・2026-12-21）
-- 流れ: begin → 本番に入れる文（APPLY と同じ中身）→ do ブロックで a〜f を確かめる → 必ず rollback（何も残らない）。
-- 違えば raise exception で止まる。全部通ると notice「ALL OK」。本番では流さない（社長OKのあと、設計役が流す。--yes は社長OKを取ってから）。
-- a 未ログイン・service_role は smv2 の2つを呼べない／b 権限の無いログインは断られる／c 管理者は状態を読め、補助科目が空・61文字・改行入りなら断られる
-- d 直営の店は作られない／e 業務委託の仮の店で、2回呼んでも型は1行（本部タスクも1件・補助科目で有効・完了）／f 今ある型の行は1文字も変わらない
begin;

-- ① 文言だけ変える（守り1の本番用の文の91行目のみ。ほかは今の本番と同じ）
create or replace function public.seisan_rule_ensure(p_store_id uuid, p_apply boolean default false, p_payable_sub text default null)
returns jsonb
language plpgsql set search_path = ''
as $f$
declare
  pv jsonb; und text[]; sub text := nullif(trim(coalesce(p_payable_sub, '')), ''); activate boolean; new_id uuid; note_txt text; label text; own_id uuid; AUTO text := '自動作成(seisan_rule_ensure)';
begin
  pv := public.seisan_rule_preview(p_store_id);
  if pv->>'result' <> 'ok' then return pv; end if;
  if pv->>'kind' = 'A' then return jsonb_build_object('result', 'skipped_direct_store'); end if;
  select coalesce(array_agg(x), '{}') into und from jsonb_array_elements_text(pv->'undecided') x;
  if pv->>'kind' = 'C' and sub is null then und := und || text '未払金の補助科目（MFの科目名）を決める（経理担当に確認）'; end if;
  activate := (pv->>'kind' = 'C' and coalesce(array_length(und, 1), 0) = 0);
  own_id := nullif(pv->>'own_rule_id', '')::uuid;
  if own_id is not null then
    if (pv->>'own_rule_active')::boolean then return jsonb_build_object('result', 'exists_active', 'rule_id', own_id); end if;
    -- ② 自動で作った「要確認」の行だけ、条件がそろえば有効にできる（人が作った行・人が止めた行は変えない）
    if coalesce(pv->>'own_rule_note', '') like '%' || AUTO || ' 要確認%' then
      -- 自分の型は重なり判定から除かれている。補助科目が渡され、ほかが全部決まった時だけ
      if not activate then return jsonb_build_object('result', 'exists_pending', 'rule_id', own_id, 'undecided', to_jsonb(und), 'candidates', pv->'payable_sub_candidates'); end if;
      if not p_apply then return jsonb_build_object('result', 'dry_would_activate_pending', 'rule_id', own_id); end if;
      -- 作った時に空だった項目も、今の値で書き直す（有効にした後の行に空が残らないようにする）
      update public.seisan_statement_rules set is_active = true, exp_payable_sub = sub, exp_tenant = pv->>'tenant', exp_payee_vendor = pv->>'payee_vendor',
             exp_corporation_id = (pv->>'corp_id')::uuid, exp_department = pv->>'dept', exp_sub = pv->>'dept', store_patterns = array(select jsonb_array_elements_text(pv->'patterns')),
             note = to_char(now() at time zone 'Asia/Tokyo','YYYY-MM-DD') || ' ' || AUTO || ' 有効（補助科目を後から確定）'
       where id = own_id and is_active = false and note like '%' || AUTO || ' 要確認%';
      if exists (select 1 from public.seisan_statement_rules x where x.id = own_id and (x.exp_corporation_id is null or coalesce(x.exp_department,'') = '' or coalesce(x.exp_sub,'') = '' or coalesce(x.exp_payable_sub,'') = ''
                 or coalesce(x.exp_payee_vendor,'') = '' or coalesce(x.exp_tenant,'') = '' or coalesce(array_length(x.store_patterns,1),0) = 0)) then
        raise exception '有効にした行に空の項目が残っています（%）', own_id;
      end if;
      return jsonb_build_object('result', 'activated', 'rule_id', own_id);
    end if;
    return jsonb_build_object('result', 'exists_manual_inactive', 'rule_id', own_id);   -- 人が作った/止めた行は触らない
  end if;
  if not p_apply then
    return jsonb_build_object('result', 'dry', 'would_activate', activate, 'kind', pv->>'kind', 'undecided', to_jsonb(und), 'candidates', pv->'payable_sub_candidates', 'terms_check', pv->>'terms_check');
  end if;
  label := pv->>'store_name';
  note_txt := to_char(now() at time zone 'Asia/Tokyo', 'YYYY-MM-DD') || ' ' || AUTO || case when activate then ' 有効' else ' 要確認: ' || array_to_string(und, ' / ') end;
  insert into public.seisan_statement_rules (store_patterns, store_label, sales_enabled, exp_tenant, exp_corporation_id, exp_payee_vendor, exp_account, exp_sub, exp_department,
         exp_payable_account, exp_payable_sub, exp_remark_tpl, is_active, note)
  values (array(select jsonb_array_elements_text(pv->'patterns')), label, false, coalesce(pv->>'tenant', 'nstyle'), (pv->>'corp_id')::uuid, coalesce(pv->>'payee_vendor', ''), '運営委託費',
          pv->>'dept', pv->>'dept', '未払金', sub, '{mo}/' || replace(label, ' ', '') || '/運営委託費', activate, note_txt)
  returning id into new_id;
  return jsonb_build_object('result', 'created', 'rule_id', new_id, 'active', activate, 'undecided', to_jsonb(und), 'candidates', pv->'payable_sub_candidates', 'terms_check', pv->>'terms_check');
end $f$;

-- ②③ 画面から呼ぶ2つの関数
create or replace function public.smv2_settle_rule_state(p_store uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare pv jsonb; v_form text; v_settle boolean; v_rid uuid; v_ract boolean; v_rnote text; v_task boolean;
begin
  perform public.smv2_require_store_admin();
  select form into v_form from public.store_add_logs where store_id = p_store and undone_at is null order by created_at desc limit 1;
  v_settle := exists (select 1 from public.settle_stores where store_id = p_store);
  pv := public.seisan_rule_preview(p_store);   -- 読み取りだけ（何も書かない）。精算の条件が無いと result=no_store_or_no_settle_store
  select r.id, r.is_active, r.note into v_rid, v_ract, v_rnote from public.seisan_statement_rules r where r.id = nullif(pv ->> 'own_rule_id', '')::uuid;
  v_task := exists (select 1 from public.hq_tasks t where t.deleted_at is null and t.status <> 'done' and t.exception_key = 'settle_rule:' || p_store::text);
  return jsonb_build_object(
    'form', v_form, 'has_settle', v_settle, 'result', pv ->> 'result', 'kind', pv ->> 'kind',
    'rule_id', v_rid, 'rule_active', coalesce(v_ract, false), 'rule_note', v_rnote,
    'rule_auto_pending', coalesce(v_rnote, '') like '%自動作成(seisan_rule_ensure) 要確認%',
    'undecided', coalesce(pv -> 'undecided', '[]'::jsonb), 'candidates', coalesce(pv -> 'payable_sub_candidates', '[]'::jsonb),
    'terms_check', pv ->> 'terms_check', 'task_open', v_task);
end $$;

create or replace function public.smv2_settle_rule_confirm(p_store uuid, p_payable_sub text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_sub text := btrim(coalesce(p_payable_sub, '')); r jsonb;
begin
  perform public.smv2_require_store_admin();
  if v_sub = '' or char_length(v_sub) > 60 then raise exception '未払金の補助科目（MFの科目名）を入力してください（60文字まで）'; end if;
  if v_sub ~ '[\r\n]' then raise exception '補助科目に改行は入れられません'; end if;
  r := public.seisan_rule_ensure(p_store, true, v_sub);      -- 型が無ければ作る／自動で作った要確認の型なら有効にする（人が作った型・止めた型は触らない）
  if r ->> 'result' in ('activated', 'exists_active') or (r ->> 'result' = 'created' and (r ->> 'active')::boolean) then
    perform public.hq_resolve_exception_task(null, null, 'settle_rule_needs_review', 'settle_rule:' || p_store::text);   -- 要確認のタスクを完了にする
  end if;
  return r;
end $$;

revoke all on function public.smv2_settle_rule_state(uuid), public.smv2_settle_rule_confirm(uuid, text) from public, anon, service_role;
grant execute on function public.smv2_settle_rule_state(uuid), public.smv2_settle_rule_confirm(uuid, text) to authenticated;

do $t$
declare r jsonb; st jsonb; cnt0 int; adm uuid; non uuid; c1 uuid; v1 uuid; s1 uuid; sA uuid; tid uuid; tid2 uuid; ok boolean; n int; msg text; long_sub text := repeat('あ', 61);
begin
  create temp table _before on commit drop as select * from public.seisan_statement_rules;
  select count(*) into cnt0 from public.seisan_statement_rules;
  select id into adm from public.users where is_active and is_master order by id limit 1;
  select id into non from public.users where is_active and not coalesce(is_master, false) and coalesce(role, '') not in ('CEO', 'HQ') order by id limit 1;
  if adm is null or non is null then raise exception 'ZZ 準備NG: 管理者または権限の無い人が見つからない'; end if;
  -- 仮の店（実データには触れない。最後に全部取り消す）
  select id into c1 from public.corporations where corp_code = 'nstyle';
  insert into public.vendors(id, name) values (gen_random_uuid(), 'ZZ試験委託先') returning id into v1;
  insert into public.stores(name, mf_department_name, corporation_id) values ('ZZ試験 新店', 'ZZ試験/新店', c1) returning id into s1;
  insert into public.settle_stores(store_key, name, sort_order, store_id, rent) values ('zz-新店', 'ZZ試験 新店', 9999, s1, 1);
  insert into public.store_operation_relations(store_id, relation_type, lease_entity_type, lease_entity_id, operator_entity_type, operator_entity_id, revenue_entity_type, revenue_entity_id, effective_from)
    values (s1, 'outsourcing', 'corporation', c1, 'vendor', v1, 'corporation', c1, date '2026-01-01');
  insert into public.stores(name, mf_department_name, corporation_id) values ('ZZ試験 直営店', 'ZZ試験/直営店', c1) returning id into sA;
  insert into public.settle_stores(store_key, name, sort_order, store_id) values ('zz-直営', 'ZZ試験 直営店', 9999, sA);

  -- ① 文言: 本番の文が直っていて、権限・属性は変わっていない
  if pg_get_functiondef('public.seisan_rule_ensure(uuid,boolean,text)'::regprocedure) like '%' || U&'\539F\3055\3093' || '%' or pg_get_functiondef('public.seisan_rule_ensure(uuid,boolean,text)'::regprocedure) not like '%（経理担当に確認）%' then raise exception 'T1 NG: 文言が直っていない'; end if;
  if has_function_privilege('anon', 'public.seisan_rule_ensure(uuid,boolean,text)', 'execute') or has_function_privilege('authenticated', 'public.seisan_rule_ensure(uuid,boolean,text)', 'execute')
     or not has_function_privilege('service_role', 'public.seisan_rule_ensure(uuid,boolean,text)', 'execute') then raise exception 'T1 NG: ensure の権限が変わった'; end if;

  -- a 未ログイン(anon)・service_role・PUBLIC は smv2 の2つを呼べない（実際に呼んでも断られる）
  if exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid in ('public.smv2_settle_rule_state(uuid)'::regprocedure, 'public.smv2_settle_rule_confirm(uuid,text)'::regprocedure) and a.grantee = 0) then raise exception 'a NG: PUBLIC に実行権がある'; end if;
  if has_function_privilege('anon', 'public.smv2_settle_rule_state(uuid)', 'execute') or has_function_privilege('anon', 'public.smv2_settle_rule_confirm(uuid,text)', 'execute')
     or has_function_privilege('service_role', 'public.smv2_settle_rule_state(uuid)', 'execute') or has_function_privilege('service_role', 'public.smv2_settle_rule_confirm(uuid,text)', 'execute')
     or not has_function_privilege('authenticated', 'public.smv2_settle_rule_state(uuid)', 'execute') or not has_function_privilege('authenticated', 'public.smv2_settle_rule_confirm(uuid,text)', 'execute') then raise exception 'a NG: 実行権の付き方が違う'; end if;
  set local role anon;
  begin perform public.smv2_settle_rule_state(s1); ok := false; exception when insufficient_privilege then ok := true; end;
  begin perform public.smv2_settle_rule_confirm(s1, 'ZZ'); ok := ok and false; exception when insufficient_privilege then ok := ok and true; end;
  reset role;
  if not ok then raise exception 'a NG: 未ログイン(anon)で呼べた'; end if;
  set local role service_role;
  begin perform public.smv2_settle_rule_state(s1); ok := false; exception when insufficient_privilege then ok := true; end;
  begin perform public.smv2_settle_rule_confirm(s1, 'ZZ'); ok := ok and false; exception when insufficient_privilege then ok := ok and true; end;
  reset role;
  if not ok then raise exception 'a NG: service_role で呼べた'; end if;

  -- b 権限の無いログインは断られる（読む・入れるの両方）
  perform set_config('request.jwt.claims', json_build_object('sub', non, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin perform public.smv2_settle_rule_state(s1); ok := false; exception when others then ok := sqlerrm like '%権限がありません%'; end;
  begin perform public.smv2_settle_rule_confirm(s1, 'ZZ補助'); ok := ok and false; exception when others then ok := ok and sqlerrm like '%権限がありません%'; end;
  reset role;
  if not ok then raise exception 'b NG: 権限の無いログインが通った'; end if;
  if (select count(*) from public.seisan_statement_rules) <> cnt0 then raise exception 'b NG: 行が増えた'; end if;

  -- c 管理者は状態を読め、補助科目が空・61文字・改行入りなら断られる（行は増えない）
  perform set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  set local role authenticated;
  st := public.smv2_settle_rule_state(s1);
  if not (st->>'has_settle')::boolean or st->>'kind' is distinct from 'C' or st->>'rule_id' is not null or (st->>'rule_active')::boolean then raise exception 'c NG: 状態の読み取りが違う %', st; end if;
  begin perform public.smv2_settle_rule_confirm(s1, ''); ok := false; exception when others then ok := sqlerrm like '%補助科目%'; end;
  if not ok then raise exception 'c NG: 空が通った'; end if;
  begin perform public.smv2_settle_rule_confirm(s1, '   '); ok := false; exception when others then ok := sqlerrm like '%補助科目%'; end;
  if not ok then raise exception 'c NG: 空白だけが通った'; end if;
  begin perform public.smv2_settle_rule_confirm(s1, long_sub); ok := false; exception when others then ok := sqlerrm like '%補助科目%'; end;
  if not ok then raise exception 'c NG: 61文字が通った'; end if;
  begin perform public.smv2_settle_rule_confirm(s1, 'ZZ' || chr(10) || '補助'); ok := false; exception when others then ok := sqlerrm like '%改行%'; end;
  if not ok then raise exception 'c NG: 改行入りが通った'; end if;
  reset role;
  if (select count(*) from public.seisan_statement_rules) <> cnt0 then raise exception 'c NG: 断られたのに行が増えた'; end if;

  -- d 直営の店は作られない（状態も confirm も skipped_direct_store・行は増えない）
  perform set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  set local role authenticated;
  st := public.smv2_settle_rule_state(sA);
  -- 状態は seisan_rule_preview の答えをそのまま返す（直営は result=ok・kind=A・型なし）。skipped_direct_store を返すのは ensure（confirm の側）だけ
  if st->>'kind' is distinct from 'A' or st->>'rule_id' is not null or (st->>'rule_active')::boolean then raise exception 'd NG: 状態 %', st; end if;
  r := public.smv2_settle_rule_confirm(sA, 'ZZ補助');
  reset role;
  if r->>'result' is distinct from 'skipped_direct_store' then raise exception 'd NG: confirm %', r; end if;
  if (select count(*) from public.seisan_statement_rules) <> cnt0 then raise exception 'd NG: 直営で行が増えた'; end if;

  -- e 業務委託の仮の店: Edge Function と同じ呼び方（ensure(店,true,null)）を2回→型は1行・要確認・文言は「経理担当」
  r := public.seisan_rule_ensure(s1, true, null);
  if r->>'result' is distinct from 'created' or (r->>'active')::boolean or r::text like '%' || U&'\539F\3055\3093' || '%' or r::text not like '%経理担当に確認%' then raise exception 'e NG: 1回目 %', r; end if;
  r := public.seisan_rule_ensure(s1, true, null);
  if r->>'result' is distinct from 'exists_pending' then raise exception 'e NG: 2回目 %', r; end if;
  if (select count(*) from public.seisan_statement_rules) <> cnt0 + 1 then raise exception 'e NG: 型が1行でない'; end if;
  -- 本部タスクは同じ店で何度作っても1件
  tid := public.hq_create_exception_task('ZZ試験 精算書の設定の確認', 'settle_rule_needs_review', 'N-Style', null, null, null, null, null, null, 'settle_rule:' || s1::text);
  tid2 := public.hq_create_exception_task('ZZ試験 精算書の設定の確認', 'settle_rule_needs_review', 'N-Style', null, null, null, null, null, null, 'settle_rule:' || s1::text);
  if tid is null or tid2 is distinct from tid then raise exception 'e NG: タスクが2件できた'; end if;
  -- 管理者の画面: 要確認＋タスクあり → 補助科目を入れて有効に → 2回目は exists_active・型は1行のまま・タスクは完了
  perform set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  set local role authenticated;
  st := public.smv2_settle_rule_state(s1);
  if st->>'rule_id' is null or (st->>'rule_active')::boolean or not (st->>'rule_auto_pending')::boolean or not (st->>'task_open')::boolean then raise exception 'e NG: 要確認の状態 %', st; end if;
  r := public.smv2_settle_rule_confirm(s1, 'ZZ補助');
  if r->>'result' is distinct from 'activated' then raise exception 'e NG: 有効にならない %', r; end if;
  r := public.smv2_settle_rule_confirm(s1, 'ZZ補助');
  if r->>'result' is distinct from 'exists_active' then raise exception 'e NG: 2回目の confirm %', r; end if;
  st := public.smv2_settle_rule_state(s1);
  reset role;
  if not (st->>'rule_active')::boolean or (st->>'task_open')::boolean then raise exception 'e NG: 有効後の状態 %', st; end if;
  if (select count(*) from public.seisan_statement_rules) <> cnt0 + 1 then raise exception 'e NG: confirm 後に型が1行でない'; end if;
  if exists (select 1 from public.hq_task_steps where task_id = tid and completed_at is null) then raise exception 'e NG: タスクが完了にならない'; end if;
  -- 作った行は自分の店だけ・補助科目が入っている
  select count(*) into n from public.seisan_statement_rules x where x.store_label = 'ZZ試験 新店' and x.is_active and x.exp_payable_sub = 'ZZ補助';
  if n <> 1 then raise exception 'e NG: 有効な行の中身 %', n; end if;

  -- f 今ある型の行は1文字も変わらない（試験前の写しと、行ごとに文字列で突き合わせ）
  if (select count(*) from public.seisan_statement_rules x join _before b on b.id = x.id) <> cnt0 then raise exception 'f NG: 今ある行が消えた'; end if;
  if exists (select 1 from public.seisan_statement_rules x join _before b on b.id = x.id where x::text is distinct from b::text) then raise exception 'f NG: 今ある型の行が変わった'; end if;
  raise notice 'ALL OK (a b c d e f): 試験は全部通りました。このあと rollback で全部取り消します';
end $t$;

rollback;
