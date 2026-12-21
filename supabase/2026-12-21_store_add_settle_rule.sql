-- 店舗追加フォーム × 精算書の設定の自動作成【下書き・未適用・本番では試験もしていない】（担当F・2026-12-21）
-- 前提: 守り1の関数4本（seisan_rule_preview / seisan_rule_ensure ほか）が本番にある（12/21 社長OKで配置済み・service_role だけが実行できる）。
-- 追加するもの（2つ。どちらも新しい関数を足すだけで、今ある関数・表は変えない）:
--   smv2_settle_rule_state(店ID)           … 画面が「今どうなっているか」を読む（読み取りだけ）。呼べる人＝店舗追加の管理者（本部・社長・マスター）
--   smv2_settle_rule_confirm(店ID, 補助科目) … 本部・マスターが、要確認の型に「未払金の補助科目」を入れて有効にする。人が入れた値だけ使う（自動では選ばない）
-- 戻し: 2026-12-21_store_add_settle_rule_ROLLBACK.sql
begin;

create or replace function public.smv2_settle_rule_state(p_store uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare pv jsonb; v_form text; v_settle boolean; v_rule record; v_task boolean;
begin
  perform public.smv2_require_store_admin();
  select form into v_form from public.store_add_logs where store_id = p_store and undone_at is null order by created_at desc limit 1;
  v_settle := exists (select 1 from public.settle_stores where store_id = p_store);
  pv := public.seisan_rule_preview(p_store);   -- 読み取りだけ（何も書かない）。精算の条件が無いと result=no_store_or_no_settle_store
  select r.id, r.is_active, r.note into v_rule from public.seisan_statement_rules r where r.id = nullif(pv ->> 'own_rule_id', '')::uuid;
  v_task := exists (select 1 from public.hq_tasks t where t.deleted_at is null and t.status <> 'done' and t.exception_key = 'settle_rule:' || p_store::text);
  return jsonb_build_object(
    'form', v_form, 'has_settle', v_settle, 'result', pv ->> 'result', 'kind', pv ->> 'kind',
    'rule_id', v_rule.id, 'rule_active', coalesce(v_rule.is_active, false), 'rule_note', v_rule.note,
    'rule_auto_pending', coalesce(v_rule.note, '') like '%自動作成(seisan_rule_ensure) 要確認%',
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
