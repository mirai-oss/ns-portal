-- 戻し（上の APPLY を取り消す）: ① は元の文（「原さんに確認」）に戻し、②③は消す。権限は create or replace で変わらない。
begin;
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
  if pv->>'kind' = 'C' and sub is null then und := und || text '未払金の補助科目（MFの科目名）を決める（原さんに確認）'; end if;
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
drop function if exists public.smv2_settle_rule_state(uuid);
drop function if exists public.smv2_settle_rule_confirm(uuid, text);
commit;
