-- 店舗追加フォーム × 精算書の設定の自動作成【本番に入れる文・下書き・未適用】（担当F・2026-12-21 設計役の直し反映）
-- 中身は3つだけ: ① seisan_rule_ensure の文言を「（原さんに確認）」→「（経理担当に確認）」に変えた create or replace（この1か所だけ。権限・属性は今のまま）
--               ② smv2_settle_rule_state（状態を読む・読み取りだけ） ③ smv2_settle_rule_confirm（本部・マスターが補助科目を入れて有効にする）
-- ②③は authenticated だけが実行できる（anon・service_role・public は不可）。今ある関数・表は①以外変えない。
-- 戻し: 2026-12-21_store_add_settle_rule_APPLY_ROLLBACK.sql ／ 試験（最後に取り消す）: 2026-12-21_store_add_settle_rule_TEST.sql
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

commit;
