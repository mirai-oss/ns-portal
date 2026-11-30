#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""段階9（固定紐付けの口座を期間へ移す／境界日数の保存設定／期間訂正の影響一覧と承認つき再分類）の実環境リハーサル。
本番 DB で SQL を流して結果を測り、必ず例外で巻き戻す（書き込みは 1 つも残らない）。
  ・使い捨ての口座・明細（売上入金に数えない種別＝日次集計に入らない）で 1〜3 を、実在ユーザー（社長・法人を限定された本部・閲覧専用の付与者）の権限で動かす。
  ・じんべぇ新横浜の口座（末尾 8278・固定紐付き）を、実際に期間へ移してみて、過去の明細の店舗・法人が 1 件も変わらないことを確かめる（巻き戻す）。
  ・前後で、本番の既存データ（日次集計の店舗別の指紋・明細の事実の指紋・口座の指紋）が同じであることを確かめる。
管理用トークン（~/.config/ns-portal/supabase_pat）の値は表示しない。出力に金額・口座番号は出さない（件数・状態・店舗名だけ）。"""
import json, os, re, sys, hashlib, urllib.request, urllib.error
HERE = os.path.dirname(os.path.abspath(__file__))
SQL = os.path.join(HERE, '..', '..', 'supabase')
S9 = open(os.path.join(SQL, '2026-11-29_bank_ledger_stage9.sql'), encoding='utf-8').read()
RB9 = open(os.path.join(SQL, '2026-11-29_bank_ledger_stage9_ROLLBACK.sql'), encoding='utf-8').read()

def body_md5(path, start, end, d='$$'):   # 本番の関数本体（prosrc）と同じ文字列の md5 を、リポジトリのファイルから作る
    s = '\n'.join(open(os.path.join(SQL, path), encoding='utf-8').read().split('\n')[start - 1:end])
    return hashlib.md5(s[s.index(d) + len(d):s.rindex(d)].encode('utf-8')).hexdigest()
S8F = '2026-11-28_bank_ledger_stage8_periods.sql'
PV, AP, AA = body_md5(S8F, 682, 699), body_md5(S8F, 743, 755), body_md5(S8F, 760, 774)

SVC = "perform set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true);"
def as_user(u):
    return "perform set_config('request.jwt.claims', json_build_object('sub', %s, 'role', 'authenticated')::text, true); set local role authenticated;" % u
def back():
    return "reset role; " + SVC
def attempt(u, expr, key):   # u の権限で expr（jsonb を返す式）を呼び、結果（ok／denied／err）を res に入れる。成功したら r に結果
    return """
  %s
  begin r := %s; res := res || jsonb_build_object('%s', 'ok'); exception when others then r := null; res := res || jsonb_build_object('%s', case when sqlerrm like '%%権限がありません%%' then 'denied' else 'err:' || left(sqlerrm, 70) end); end;
  %s""" % (as_user(u), expr, key, key, back())

FP_TX = "(select md5(string_agg(concat_ws('|', id, bank_account_id, store_id, corporation_id, txn_date, description, deposit_amount, withdrawal_amount, tx_kind, counts_as_sales_deposit, adj_txn_date, adj_description, adj_deposit_amount, adj_withdrawal_amount, match_status, confirm_status, updated_at), ';' order by id)) from public.bank_transactions where bank_account_id is null or bank_account_id <> all (coalesce(dz, '{}'::uuid[])))"
FP_ACCT = "(select md5(string_agg(ba::text, ';' order by ba.id)) from public.bank_accounts ba where ba.id <> all (coalesce(dz, '{}'::uuid[])) and ba.id is distinct from j_acct)"
FP_DAILY = "create temporary table %s on commit drop as select store_id, md5(string_agg(deposit_date::text || ':' || amount::text || ':' || deposit_count::text || ':' || coalesce(corporation_id::text, ''), ',' order by deposit_date, corporation_id)) h, count(*) n from public.bank_deposit_daily() group by 1;"

body = r"""
do $__r__$
declare s9 text := $__s9__$__S9__$__s9__$; rb9 text := $__rb9__$__RB9__$__rb9__$;
  res jsonb := '{}'::jsonb; r jsonb; n int; x jsonb; e text;
  ceo uuid; ro uuid; ltd uuid; ltd_corps uuid[]; c_a uuid; c_b uuid; s_a uuid; s_b uuid; s_a2 uuid;
  dz uuid[] := '{}'::uuid[]; a1 uuid; a2 uuid; a3 uuid; aq uuid; pq uuid; pq3 uuid; j_acct uuid; j_store uuid; j_from date; j_pid uuid;
  fp_tx0 text; fp_acct0 text; j_tx0 text; j_n int; j_withstore int;
begin
  __SVC__
  res := res || jsonb_build_object('pre_preview_body_matches_stage8', (select md5(prosrc) from pg_proc where oid = 'public.bank_period_preview(uuid,integer)'::regprocedure) = '__PV__',
                                   'pre_apply_body_matches_stage8', (select md5(prosrc) from pg_proc where oid = 'public.bank_period_apply(uuid,text,boolean,integer)'::regprocedure) = '__AP__',
                                   'pre_apply_all_body_matches_stage8', (select md5(prosrc) from pg_proc where oid = 'public.bank_period_apply_all(text,integer)'::regprocedure) = '__AA__',
                                   'pre_periods_count', (select count(*) from public.bank_account_store_periods),
                                   'pre_stage9_objects', (select count(*) from pg_proc where proname in ('bank_account_to_periods', 'bank_period_impact', 'bank_period_reclassify', 'bank_period_boundary_days')));
  -- じんべぇ新横浜（末尾 8278）の口座
  select a.id, a.store_id into j_acct, j_store from public.bank_accounts a where a.account_last4 = '8278';
  fp_tx0 := __FP_TX__; fp_acct0 := __FP_ACCT__;
  __D0__
  execute s9; execute s9;
  res := res || jsonb_build_object('s9_applied_twice', true, 'setting_initial', public.bank_period_boundary_days(),
     'anon_can_execute_new', (select bool_or(has_function_privilege('anon', p.oid, 'execute')) from pg_proc p where p.proname in ('bank_account_to_periods', 'bank_period_impact', 'bank_period_impact_core', 'bank_period_reclassify', 'bank_period_boundary_days', 'bank_period_boundary_days_set')),
     'new_all_security_definer', (select bool_and(p.prosecdef and p.proconfig::text like '%search_path=public%') from pg_proc p where p.proname in ('bank_account_to_periods', 'bank_period_impact', 'bank_period_impact_core', 'bank_period_reclassify', 'bank_period_boundary_days', 'bank_period_boundary_days_set')),
     'settings_rls_on', (select bool_and(relrowsecurity) from pg_class where oid in ('public.bank_ledger_settings'::regclass, 'public.bank_ledger_settings_history'::regclass)));

  -- 実在ユーザー: 社長／閲覧専用の付与者（1 人）／法人を限定された本部（全法人の付与が無く、見てよい法人が 1 つ以上ある本部）
  select id into ceo from public.users where role = 'CEO' and is_active order by id limit 1;
  select g.user_id into ro from public.bank_ledger_global_users g join public.users u on u.id = g.user_id where g.revoked_at is null and g.read_only and u.is_active order by g.granted_at limit 1;
  for x in select to_jsonb(u) j from public.users u where u.is_active and u.role = 'HQ' and not exists (select 1 from public.bank_ledger_global_users g where g.user_id = u.id and g.revoked_at is null) order by u.id loop
    perform set_config('request.jwt.claims', json_build_object('sub', x ->> 'id', 'role', 'authenticated')::text, true);
    ltd_corps := public.bank_allowed_corp_ids();
    if coalesce(array_length(ltd_corps, 1), 0) > 0 and not public.bank_global_admin() then ltd := (x ->> 'id')::uuid; exit; end if;
  end loop;
  __SVC__
  res := res || jsonb_build_object('users_found', jsonb_build_object('ceo', ceo is not null, 'read_only_grantee', ro is not null, 'corp_limited_hq', ltd is not null, 'corp_limited_hq_corp_count', coalesce(array_length(ltd_corps, 1), 0)));
  -- 店舗: 法人 A（限定の本部が見てよい法人。いなければ任意）の店舗 2 つと、別の法人 B の店舗
  select s.corporation_id into c_a from public.stores s where s.corporation_id is not null and (ltd is null or s.corporation_id = any (ltd_corps))
   group by 1 order by count(*) desc, 1 limit 1;
  select s.id into s_a from public.stores s where s.corporation_id = c_a order by s.id limit 1;
  select s.id into s_a2 from public.stores s where s.corporation_id = c_a and s.id <> s_a order by s.id limit 1;
  select s.corporation_id into c_b from public.stores s where s.corporation_id is not null and s.corporation_id <> c_a and (ltd is null or not (s.corporation_id = any (ltd_corps))) order by s.corporation_id limit 1;
  select s.id into s_b from public.stores s where s.corporation_id = c_b order by s.id limit 1;
  res := res || jsonb_build_object('stores_found', jsonb_build_object('s_a', s_a is not null, 's_a2', s_a2 is not null, 's_b_other_corp', s_b is not null,
     'store_corp_on_matches', public.store_corporation_on(s_a, date '2026-10-01') = c_a and public.store_corporation_on(s_b, date '2026-10-21') = c_b));

  -- ===== 1. 使い捨ての固定紐付け口座を期間へ移す =====
  a1 := public.bank_account_upsert('gmo_aozora', 'rehearsal_s9', 'REH-S9-0000001', 'リハーサル用（巻き戻す）', null);
  a2 := public.bank_account_upsert('gmo_aozora', 'rehearsal_s9', 'REH-S9-0000002', 'リハーサル用（巻き戻す）', null);
  a3 := public.bank_account_upsert('gmo_aozora', 'rehearsal_s9', 'REH-S9-0000003', 'リハーサル用（巻き戻す）', null);
  aq := public.bank_account_upsert('gmo_aozora', 'rehearsal_s9', 'REH-S9-0000004', 'リハーサル用（巻き戻す）', null);
  dz := array[a1, a2, a3, aq];
  update public.bank_accounts set corporation_id = c_a, store_id = s_a, store_status = 'assigned' where id = a1;
  update public.bank_accounts set corporation_id = c_b, store_id = s_b, store_status = 'assigned' where id = a2;
  update public.bank_accounts set corporation_id = c_a, store_id = coalesce(s_a2, s_a), store_status = 'assigned' where id = a3;
  update public.bank_accounts set corporation_id = c_a where id = aq;
  insert into public.bank_transactions (bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
    (a1, c_a, s_a, date '2026-05-10', 'reh9 過去', 1, 'manual_entry', 'reh9-1', 'verified', 'interest', false),
    (a1, c_a, s_a, date '2026-07-10', 'reh9 過去', 2, 'manual_entry', 'reh9-2', 'verified', 'interest', false),
    (a1, c_a, s_a, date '2026-09-10', 'reh9 過去', 3, 'manual_entry', 'reh9-3', 'verified', 'interest', false),
    (a1, c_a, null, date '2026-10-10', 'reh9 未確定', 4, 'manual_entry', 'reh9-4', 'verified', 'interest', false);
  update public.bank_transactions set confirm_status = 'confirmed', confirmed_at = now() where bank_account_id = a1 and dedupe_key = 'reh9-2';
  create temporary table _a1 on commit drop as select id, store_id, corporation_id from public.bank_transactions where bank_account_id = a1;
  __T_RO_A1__
  __T_LTD_A2__
  __T_CEO_A1__
  res := res || jsonb_build_object('m1_ceo_result', r - 'account_id' - 'period_id' - 'history_id' - 'sales_corporation_id',
     'm1_past_tx_unchanged', (select count(*) from _a1 o join public.bank_transactions t on t.id = o.id where t.store_id is not distinct from o.store_id and t.corporation_id is not distinct from o.corporation_id) = 4,
     'm1_account_store_cleared', (select store_id is null and store_status = 'unassigned' from public.bank_accounts where id = a1),
     'm1_period', (select jsonb_build_object('n', count(*), 'store_ok', bool_and(store_id = s_a), 'open_end', bool_and(valid_to is null), 'sales_corp_ok', bool_and(sales_corporation_id = c_a)) from public.bank_account_store_periods where bank_account_id = a1),
     'm1_account_history', (select jsonb_build_object('n', count(*), 'to_periods', bool_and((after_values ->> 'to_periods')::boolean), 'before_store_ok', bool_and(before_values ->> 'store_id' = s_a::text), 'actor_is_ceo', bool_and(actor_id = ceo)) from public.bank_assignment_history where account_id = a1 and kind = 'account'));
  __T_CEO_REVERT__
  __T_LTD_A3__

  -- ===== 2. 境界日数の保存設定 =====
  __T_RO_SET__
  __T_LTD_SET__
  __T_CEO_SET__
  res := res || jsonb_build_object('m2_after_set', public.bank_period_boundary_days(),
     'm2_history', (select jsonb_build_object('n', count(*), 'last_before', (array_agg(before_value order by created_at desc))[1], 'last_after', (array_agg(after_value order by created_at desc))[1]) from public.bank_ledger_settings_history));
  begin execute rb9; res := res || jsonb_build_object('m2_rollback_blocked_after_change', false); exception when others then res := res || jsonb_build_object('m2_rollback_blocked_after_change', sqlerrm like '%取り消しを中止%'); end;

  -- ===== 3. 期間訂正の影響一覧と承認つき再分類 =====
  insert into public.bank_transactions (bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit)
    select aq, c_a, null, d::date, 'reh9 q', 1, 'manual_entry', 'reh9-q-' || d::date, 'verified', 'interest', false
      from unnest(array['2026-10-15', '2026-10-20', '2026-10-22', '2026-10-23', '2026-10-25']) d;
  __AS_CEO__
  r := public.bank_period_add(aq, s_a, date '2026-10-01', date '2026-10-31', 'リハーサル'); pq := (r ->> 'period_id')::uuid;
  r := public.bank_period_apply(aq, 'リハーサル', true);
  res := res || jsonb_build_object('m3_applied', r -> 'applied');
  __BACK__
  update public.bank_transactions set confirm_status = 'confirmed', confirmed_at = now() where bank_account_id = aq and txn_date = date '2026-10-25';
  __AS_CEO__
  r := public.bank_period_correct(pq, date '2026-10-01', date '2026-10-18', 'リハーサル（訂正）');
  res := res || jsonb_build_object('m3_correct_outside', r -> 'applied_transactions_now_outside_range');
  r := public.bank_period_add(aq, s_b, date '2026-10-21', null, 'リハーサル（別法人の店舗）'); pq3 := (r ->> 'period_id')::uuid;
  res := res || jsonb_build_object('m3_impact_ceo', (select jsonb_agg(jsonb_build_object('d', txn_date, 'exp_store_is_b', expected_store_id = s_b, 'exp_unassigned', expected_store_id is null, 'reclassifiable', reclassifiable, 'why', not_reclassifiable_reason) order by txn_date) from public.bank_period_impact(pq)));
  __BACK__
  __T_RO_IMPACT__
  __T_TEN_IMPACT__
  if ltd is not null then
    __AS_LTD__
    res := res || jsonb_build_object('m3_impact_ltd', (select jsonb_agg(jsonb_build_object('d', txn_date, 'reclassifiable', reclassifiable, 'why', not_reclassifiable_reason) order by txn_date) from public.bank_period_impact(pq)));
    __BACK__
  end if;
  __T_RO_RECL__
  __T_CEO_RECL_BADCOUNT__
  __T_CEO_RECL_CONFIRMED__
  __T_LTD_RECL_OTHERCORP__
  __T_LTD_RECL_GAP__
  __T_CEO_RECL_B__
  res := res || jsonb_build_object('m3_after', (select jsonb_agg(jsonb_build_object('d', txn_date, 'store', case when store_id = s_a then 'A' when store_id = s_b then 'B' when store_id is null then '-' else '?' end, 'corp_b', corporation_id = c_b) order by txn_date) from public.bank_transactions where bank_account_id = aq),
     'm3_reclass_history', (select jsonb_build_object('n', count(*), 'all_reassign', bool_and(action = 'reassign'), 'has_confirmed_count', bool_and(after_values ? 'confirmed_count'), 'has_before_after', bool_and(before_values ? 'store_id' and after_values ? 'store_id'), 'reason_ok', bool_and(reason like 'リハーサル%')) from public.bank_assignment_history where account_id = aq and after_values ? 'reclassified_from_period'),
     'm3_impact_remaining', (select count(*) from public.bank_period_impact_core(pq, 7)));

  -- ===== 4. じんべぇ新横浜（8278）の移行の巻き戻しリハーサル =====
  if j_acct is not null then
    select min(txn_date), count(*), count(*) filter (where store_id is not null) into j_from, j_n, j_withstore from public.bank_transactions where bank_account_id = j_acct;
    j_tx0 := (select md5(string_agg(bt::text, ';' order by bt.id)) from public.bank_transactions bt where bt.bank_account_id = j_acct);
    res := res || jsonb_build_object('j_store', (select name from public.stores where id = j_store), 'j_has_store_before', j_store is not null, 'j_tx_count', j_n, 'j_tx_with_store', j_withstore,
                                     'j_periods_before', (select count(*) from public.bank_account_store_periods where bank_account_id = j_acct));
    __AS_CEO__
    begin
      r := public.bank_account_to_periods(j_acct, j_store, j_from, 'リハーサル（巻き戻す）: 固定紐付けから期間へ');
      res := res || jsonb_build_object('j_migrate', r - 'account_id' - 'period_id' - 'history_id' - 'sales_corporation_id');
    exception when others then res := res || jsonb_build_object('j_migrate_error', left(sqlerrm, 120)); end;
    res := res || jsonb_build_object('j_preview_would_apply', (select count(*) filter (where applied_by_default) from public.bank_period_preview(j_acct)), 'j_preview_boundary', (select count(*) filter (where is_boundary) from public.bank_period_preview(j_acct)));
    begin perform public.bank_account_assign_store(j_acct, j_store, 'リハーサル'); res := res || jsonb_build_object('j_bulk_assign_rejected', false); exception when others then res := res || jsonb_build_object('j_bulk_assign_rejected', sqlerrm like '%期間のある口座%'); end;
    begin perform public.bank_assignment_revert((select id from public.bank_assignment_history where account_id = j_acct and kind = 'account' and after_values ? 'to_periods'), 'リハーサル'); res := res || jsonb_build_object('j_revert_rejected', false); exception when others then res := res || jsonb_build_object('j_revert_rejected', sqlerrm like '%期間のある口座%'); end;
    __BACK__
    res := res || jsonb_build_object('j_tx_all_columns_unchanged', (select md5(string_agg(bt::text, ';' order by bt.id)) from public.bank_transactions bt where bt.bank_account_id = j_acct) = j_tx0,
       'j_account_store_now', (select case when store_id is null then 'none' else 'still_set' end from public.bank_accounts where id = j_acct),
       'j_period', (select jsonb_build_object('n', count(*), 'store_ok', bool_and(store_id = j_store), 'open_end', bool_and(valid_to is null), 'from_is_first_tx_date', bool_and(valid_from = j_from)) from public.bank_account_store_periods where bank_account_id = j_acct));
  else
    res := res || jsonb_build_object('j_account_found', false);
  end if;

  -- ===== 前後の比較（本番の既存データ）=====
  __D1__
  res := res || jsonb_build_object('after_tx_fact_fingerprint_same', __FP_TX__ = fp_tx0, 'after_accounts_fingerprint_same_excl_8278', __FP_ACCT__ = fp_acct0,
     'after_daily_stores_total', (select count(*) from _d0), 'after_daily_stores_same', (select count(*) from _d0 a join _d1 b on a.store_id = b.store_id and a.h = b.h and a.n = b.n),
     'after_daily_stores_changed', (select coalesce(jsonb_agg(s.name), '[]'::jsonb) from _d0 a left join _d1 b on a.store_id = b.store_id left join public.stores s on s.id = a.store_id where b.h is distinct from a.h),
     'after_daily_new_stores', (select count(*) from _d1 b where not exists (select 1 from _d0 a where a.store_id = b.store_id)));
  raise exception '#S9#%', res::text;
end
$__r__$;
"""

def T(u, expr, key): return attempt(u, expr, key)
subs = {
  '__T_RO_A1__': T('ro', "public.bank_account_to_periods(a1, s_a, date '2026-06-01', 'リハーサル')", 'm1_readonly_grantee'),
  '__T_LTD_A2__': "if ltd is not null then " + T('ltd', "public.bank_account_to_periods(a2, s_b, date '2026-06-01', 'リハーサル')", 'm1_ltd_other_corp') + " end if;",
  '__T_CEO_A1__': T('ceo', "public.bank_account_to_periods(a1, s_a, date '2026-06-01', 'リハーサル（社長）')", 'm1_ceo'),
  '__T_CEO_REVERT__': T('ceo', "public.bank_assignment_revert((select id from public.bank_assignment_history where account_id = a1 and kind = 'account'), 'リハーサル')", 'm1_revert_by_ceo'),
  '__T_LTD_A3__': "if ltd is not null then " + T('ltd', "public.bank_account_to_periods(a3, coalesce(s_a2, s_a), date '2026-06-01', 'リハーサル（限定の本部）')", 'm1_ltd_own_corp') + " end if;",
  '__T_RO_SET__': T('ro', "public.bank_period_boundary_days_set(3, 'リハーサル')", 'm2_set_readonly_grantee'),
  '__T_LTD_SET__': "if ltd is not null then " + T('ltd', "public.bank_period_boundary_days_set(3, 'リハーサル')", 'm2_set_ltd') + " end if;",
  '__T_CEO_SET__': T('ceo', "public.bank_period_boundary_days_set(3, 'リハーサル（社長）')", 'm2_set_ceo'),
  '__T_RO_IMPACT__': T('ro', "(select jsonb_build_object('n', count(*)) from public.bank_period_impact(pq))", 'm3_impact_readonly_grantee_read'),
  '__T_TEN_IMPACT__': T("(select id from public.users where role = 'TENCHO' and is_active order by id limit 1)", "(select jsonb_build_object('n', count(*)) from public.bank_period_impact(pq))", 'm3_impact_tencho'),
  '__T_RO_RECL__': T('ro', "public.bank_period_reclassify(pq, array(select id from public.bank_transactions where bank_account_id = aq and txn_date = date '2026-10-20'), 1, 'リハーサル')", 'm3_reclassify_readonly_grantee'),
  '__T_CEO_RECL_BADCOUNT__': T('ceo', "public.bank_period_reclassify(pq, array(select id from public.bank_transactions where bank_account_id = aq and txn_date in (date '2026-10-22', date '2026-10-23')), 1, 'リハーサル')", 'm3_reclassify_count_mismatch'),
  '__T_CEO_RECL_CONFIRMED__': T('ceo', "public.bank_period_reclassify(pq, array(select id from public.bank_transactions where bank_account_id = aq and txn_date = date '2026-10-25'), 1, 'リハーサル')", 'm3_reclassify_confirmed'),
  '__T_LTD_RECL_OTHERCORP__': "if ltd is not null then " + T('ltd', "public.bank_period_reclassify(pq, array(select id from public.bank_transactions where bank_account_id = aq and txn_date = date '2026-10-22'), 1, 'リハーサル')", 'm3_reclassify_ltd_to_other_corp') + " end if;",
  '__T_LTD_RECL_GAP__': "if ltd is not null then " + T('ltd', "public.bank_period_reclassify(pq, array(select id from public.bank_transactions where bank_account_id = aq and txn_date = date '2026-10-20'), 1, 'リハーサル（限定の本部）')", 'm3_reclassify_ltd_gap') + " end if;",
  '__T_CEO_RECL_B__': T('ceo', "public.bank_period_reclassify(pq, array(select id from public.bank_transactions where bank_account_id = aq and txn_date in (date '2026-10-22', date '2026-10-23')), 2, 'リハーサル（社長）')", 'm3_reclassify_ceo'),
  '__AS_CEO__': as_user('ceo'), '__AS_LTD__': as_user('ltd'), '__BACK__': back(), '__SVC__': SVC,
  '__D0__': FP_DAILY % '_d0', '__D1__': FP_DAILY % '_d1', '__FP_TX__': FP_TX, '__FP_ACCT__': FP_ACCT,
  '__PV__': PV, '__AP__': AP, '__AA__': AA,
}
for k, v in subs.items(): body = body.replace(k, v)
for t in ('$__s9__$', '$__rb9__$', '$__r__$'): assert t not in S9 + RB9
body = body.replace('__S9__', S9).replace('__RB9__', RB9)
if '--print' in sys.argv: print(body); sys.exit(0)
pat = open(os.path.expanduser('~/.config/ns-portal/supabase_pat')).read().strip()
req = urllib.request.Request('https://api.supabase.com/v1/projects/uuvsxzhpxtghojoubjcc/database/query', data=json.dumps({'query': body}).encode(), headers={'Authorization': 'Bearer ' + pat, 'Content-Type': 'application/json', 'User-Agent': 'curl/8'})
try:
    urllib.request.urlopen(req, timeout=600).read(); print('想定外: 例外で終わらず成功（書き込みが残った可能性）'); sys.exit(2)
except urllib.error.HTTPError as e:
    raw = e.read().decode()
try: msg = json.loads(raw).get('message', raw)
except Exception: msg = raw
m = re.search(r'#S9#(\{.*\})', msg, re.S)
if not m: print('失敗:'); print(msg[:3000]); sys.exit(1)
print('リハーサル 段階9（実環境・必ず巻き戻し済み）')
for k, v in json.loads(m.group(1)).items(): print(k, json.dumps(v, ensure_ascii=False)[:900])
