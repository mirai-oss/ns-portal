#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""段階8（期間履歴・二重計上の解消）の実環境リハーサル。本番 DB で SQL を流して結果を測り、必ず例外で巻き戻す（書き込みは 1 つも残らない）。
使い方: python3 rehearsal_stage8.py [A|B|C]
  A: 適用前に照合（bank_reconcile_run）を流して不具合を測る → 段階8を流す → supersede を実行 → 別バッチで照合を流し直し、効果を測る
  B: 段階8を先に流す → supersede を実行 → 初めての照合（本番での実際の順序）を流す
  C: 段階8を流す → 使い捨ての口座・明細で期間の関数（追加・確認・適用・一括紐付けの拒否）を、実在の社長ユーザーの権限で動かす
管理用トークン（~/.config/ns-portal/supabase_pat）の値は表示しない。出力に金額・口座番号は出さない（件数・店舗名・状態だけ）。"""
import json, os, re, sys, hashlib, urllib.request, urllib.error
HERE = os.path.dirname(os.path.abspath(__file__))
SQL = os.path.join(HERE, '..', '..', 'supabase')
S8 = open(os.path.join(SQL, '2026-11-28_bank_ledger_stage8_periods.sql'), encoding='utf-8').read()
RB8 = open(os.path.join(SQL, '2026-11-28_bank_ledger_stage8_periods_ROLLBACK.sql'), encoding='utf-8').read()

def body_md5(path, start, end, d):   # 本番の関数本体（prosrc）と同じ文字列の md5 を、リポジトリのファイルから作る（d は本体を囲む $$ か $function$）
    s = '\n'.join(open(os.path.join(SQL, path), encoding='utf-8').read().split('\n')[start - 1:end])
    return hashlib.md5(s[s.index(d) + len(d):s.rindex(d)].encode('utf-8')).hexdigest()
G_MD5 = body_md5('2026-11-27_bank_ledger_stage1.sql', 283, 354, '$$')
D_MD5 = body_md5('2026-11-28_bank_ledger_stage6.sql', 59, 95, '$function$')
P_MD5 = body_md5('2026-11-28_bank_ledger_stage4.sql', 84, 181, '$$')

COMMON = r"""
declare s8 text := $__s8__$__S8__$__s8__$; rb8 text := $__rb8__$__RB8__$__rb8__$; res jsonb := '{}'::jsonb; b1 uuid; nb uuid; run jsonb; r jsonb; n int; x jsonb;
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  res := res || jsonb_build_object('pre_guard_body_matches_repo', (select md5(prosrc) from pg_proc where oid = 'public.bank_tx_guard()'::regprocedure) = '__G__',
                                   'pre_daily_body_matches_repo', (select md5(prosrc) from pg_proc where oid = 'public.bank_deposit_daily(date,date)'::regprocedure) = '__D__',
                                   'pre_plan_body_matches_repo', (select md5(prosrc) from pg_proc where oid = 'public.bank_legacy_plan(uuid)'::regprocedure) = '__P__',
                                   'pre_constraints', (select jsonb_agg(conname order by conname) from pg_constraint where conname in ('bank_transactions_match_status_check', 'bank_transaction_events_event_kind_check')),
                                   'pre_tx_by_status', (select jsonb_object_agg(match_status || '/' || source_kind, c) from (select match_status, source_kind, count(*) c from public.bank_transactions group by 1, 2) q));
  select id into b1 from public.bank_legacy_batches order by created_at limit 1;
  create temporary table _d0 on commit drop as select store_id, md5(string_agg(deposit_date::text || ':' || amount::text || ':' || deposit_count::text, ',' order by deposit_date, corporation_id)) h, count(*) n from public.bank_deposit_daily() group by 1;
"""
HELP = r"""
  -- 以降は関数として使う小さな計測
"""
TAIL_MEASURE = r"""
create temporary table _d1 on commit drop as select store_id, md5(string_agg(deposit_date::text || ':' || amount::text || ':' || deposit_count::text, ',' order by deposit_date, corporation_id)) h, count(*) n from public.bank_deposit_daily() group by 1;
"""

def scenario(kind):
    if kind == 'A':
        mid = r"""
  -- 適用前の照合（不具合の測定）
  run := public.bank_reconcile_run(b1, null, (now() at time zone 'Asia/Tokyo')::date);
  res := res || jsonb_build_object('A1_before_status', run ->> 'status', 'A1_before_mismatches_open', run -> 'mismatches_open', 'A1_before_unexplained', run -> 'unexplained', 'A1_before_unpaired_bank', run -> 'unpaired_bank',
     'A1_before_bank_only_open_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_diff_items where kind = 'bank_only' and status in ('open', 'held') group by 1) q join public.stores s on s.id = q.store_id),
     'A1_before_bank_only_open_total', (select count(*) from public.bank_diff_items where kind = 'bank_only' and status in ('open', 'held')),
     'A1_before_mismatch_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_reconcile_mismatches where status = 'open' group by 1) q join public.stores s on s.id = q.store_id));
  create temporary table _d0b on commit drop as select store_id, md5(string_agg(deposit_date::text || ':' || amount::text || ':' || deposit_count::text, ',' order by deposit_date, corporation_id)) h, count(*) n from public.bank_deposit_daily() group by 1;
  execute s8; execute s8;
  x := public.bank_legacy_supersede_run(null, null, 'リハーサル（巻き戻す）', true);
  res := res || jsonb_build_object('A2_dry_would_supersede', x -> 'would_supersede', 'A2_dry_groups', x -> 'groups_matched', 'A2_dry_mismatch_group_count', x -> 'mismatch_group_count', 'A2_dry_changed_nothing', (select count(*) from public.bank_transactions where match_status = 'superseded') = 0);
  x := public.bank_legacy_supersede_run(null, null, 'リハーサル（巻き戻す）');
  res := res || jsonb_build_object('A3_superseded', x -> 'superseded', 'A3_bank_only_items_resolved', x -> 'bank_only_items_resolved', 'A3_mismatch_group_count', x -> 'mismatch_group_count',
     'A3_superseded_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_legacy_supersede group by 1) q join public.stores s on s.id = q.store_id),
     'A3_mismatch_groups_by_store', (select coalesce(jsonb_object_agg(coalesce(s.name, q.sid), q.c), '{}'::jsonb) from (select g.v ->> 'store_id' sid, count(*) c from jsonb_array_elements(x -> 'mismatch_groups') as g(v) group by 1) q left join public.stores s on s.id = q.sid::uuid));
  x := public.bank_legacy_supersede_run(null, null, 'リハーサル（2 回目）');
  res := res || jsonb_build_object('A4_second_run_superseded', x -> 'superseded');
  -- 同じ旧シートの取り出しを別バッチとして写して、もう一度照合（内容のハッシュ・出現番号は同じ＝すべて既存の旧行として扱われる）
  insert into public.bank_legacy_batches (source, row_count, notes_count, columns_present, payload_sha256, note)
    select 'rehearsal', row_count, 0, columns_present, encode(sha256(convert_to('s8-copy-' || gen_random_uuid()::text, 'UTF8')), 'hex'), 'リハーサル用の写し' from public.bank_legacy_batches where id = b1 returning id into nb;
  insert into public.bank_legacy_rows (batch_id, row_no, store_raw, store_id, txn_date, amount, description, token, registered_at, kind, content_hash, ordinal)
    select nb, row_no, store_raw, store_id, txn_date, amount, description, token, registered_at, kind, content_hash, ordinal from public.bank_legacy_rows where batch_id = b1;
  run := public.bank_reconcile_run(nb, b1, (now() at time zone 'Asia/Tokyo')::date + 1);
  res := res || jsonb_build_object('A5_after_status', run ->> 'status', 'A5_after_mismatches_open', run -> 'mismatches_open', 'A5_after_resolved', run -> 'resolved', 'A5_after_unexplained', run -> 'unexplained', 'A5_after_unpaired_bank', run -> 'unpaired_bank',
     'A5_after_bank_only_open_total', (select count(*) from public.bank_diff_items where kind = 'bank_only' and status in ('open', 'held')),
     'A5_after_bank_only_open_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_diff_items where kind = 'bank_only' and status in ('open', 'held') group by 1) q join public.stores s on s.id = q.store_id),
     'A5_after_mismatch_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_reconcile_mismatches where status = 'open' group by 1) q join public.stores s on s.id = q.store_id));
  res := res || jsonb_build_object('A5_after_remaining_mismatches', (select jsonb_agg(jsonb_build_object('store', s.name, 'date', m.txn_date, 'cause', m.cause, 'is_timing', m.is_timing, 'legacy_count', m.legacy_count, 'ledger_count', m.ledger_count) order by m.txn_date) from public.bank_reconcile_mismatches m join public.stores s on s.id = m.store_id where m.status = 'open'),
     'A5_after_remaining_bank_only', (select jsonb_agg(jsonb_build_object('store', s.name, 'date', d.txn_date, 'status', d.status, 'timing', d.detail -> 'timing') order by d.txn_date) from public.bank_diff_items d join public.stores s on s.id = d.store_id where d.kind = 'bank_only' and d.status in ('open', 'held')));
  create temporary table _d1 on commit drop as select store_id, md5(string_agg(deposit_date::text || ':' || amount::text || ':' || deposit_count::text, ',' order by deposit_date, corporation_id)) h, count(*) n from public.bank_deposit_daily() group by 1;
  res := res || jsonb_build_object('A6_stores_daily_changed', (select coalesce(jsonb_object_agg(s.name, jsonb_build_object('rows_before', a.n, 'rows_after', b.n)), '{}'::jsonb) from _d0b a join _d1 b on a.store_id = b.store_id join public.stores s on s.id = a.store_id where a.h <> b.h),
     'A6_stores_daily_unchanged', (select count(*) from _d0b a join _d1 b on a.store_id = b.store_id where a.h = b.h),
     'A6_stores_total', (select count(*) from _d0b));
  -- 原本の事実が変わっていない: 銀行 CSV 由来の行は 1 行も更新されていない／旧行は match_status と更新日時だけが違う
  res := res || jsonb_build_object('A7_bank_rows_updated_count', (select count(*) from public.bank_transactions where source_kind in ('playwright', 'manual_csv') and updated_at > now() - interval '1 hour'),
     'A7_supersede_events', (select count(*) from public.bank_transaction_events where event_kind = 'supersede'),
     'A7_legacy_superseded', (select count(*) from public.bank_transactions where match_status = 'superseded'));
  -- ロールバック SQL: 置き換え済みがあるので止まる
  begin execute rb8; res := res || jsonb_build_object('A8_rollback_blocked', false); exception when others then res := res || jsonb_build_object('A8_rollback_blocked', sqlerrm like '%取り消しを中止%'); end;
"""
    elif kind == 'B':
        mid = r"""
  execute s8;
  x := public.bank_legacy_supersede_run(null, null, 'リハーサル（巻き戻す）');
  res := res || jsonb_build_object('B1_superseded', x -> 'superseded', 'B1_mismatch_group_count', x -> 'mismatch_group_count', 'B1_bank_only_items_resolved', x -> 'bank_only_items_resolved',
     'B1_superseded_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_legacy_supersede group by 1) q join public.stores s on s.id = q.store_id));
  -- 本番での実際の順序: 置き換えのあとの、初めての照合
  run := public.bank_reconcile_run(b1, null, (now() at time zone 'Asia/Tokyo')::date);
  res := res || jsonb_build_object('B2_status', run ->> 'status', 'B2_mismatches_open', run -> 'mismatches_open', 'B2_unexplained', run -> 'unexplained', 'B2_timing', run -> 'timing', 'B2_unpaired_bank', run -> 'unpaired_bank', 'B2_unpaired_legacy', run -> 'unpaired_legacy', 'B2_paired_total', run -> 'paired_total',
     'B2_bank_only_open_total', (select count(*) from public.bank_diff_items where kind = 'bank_only' and status in ('open', 'held')),
     'B2_bank_only_open_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_diff_items where kind = 'bank_only' and status in ('open', 'held') group by 1) q join public.stores s on s.id = q.store_id),
     'B2_mismatch_by_store', (select coalesce(jsonb_object_agg(s.name, c), '{}'::jsonb) from (select store_id, count(*) c from public.bank_reconcile_mismatches where status = 'open' group by 1) q join public.stores s on s.id = q.store_id));
"""
    else:   # C: 期間の関数（使い捨ての口座・明細・実在の社長ユーザーの権限）
        mid = r"""
  execute s8;
  declare ceo uuid; s_a uuid; s_b uuid; c_a uuid; c_b uuid; acct uuid; p1 uuid; e text; pr jsonb;
  begin
    select id into ceo from public.users where role = 'CEO' and is_active limit 1;
    select s.id, s.corporation_id into s_a, c_a from public.stores s where s.corporation_id is not null order by s.id limit 1;
    select s.id, s.corporation_id into s_b, c_b from public.stores s where s.corporation_id is not null and s.corporation_id <> c_a order by s.id limit 1;
    acct := public.bank_account_upsert('gmo_aozora', 'rehearsal_s8', 'REH-S8-0000001', 'リハーサル用（巻き戻す）', null);
    update public.bank_accounts set corporation_id = c_a where id = acct;
    insert into public.bank_transactions (bank_account_id, corporation_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
      (acct, c_a, date '2026-09-01', 'reh 期間外', 100, 'manual_entry', 'reh-1', 'verified', 'atm_deposit', true),
      (acct, c_a, date '2026-10-02', 'reh 境界', 200, 'manual_entry', 'reh-2', 'verified', 'atm_deposit', true),
      (acct, c_a, date '2026-10-20', 'reh 途中', 300, 'manual_entry', 'reh-3', 'verified', 'atm_deposit', true),
      (acct, c_a, date '2026-11-20', 'reh 別店舗の期間', 400, 'manual_entry', 'reh-4', 'verified', 'atm_deposit', true);
    perform set_config('request.jwt.claims', json_build_object('sub', ceo, 'role', 'authenticated')::text, true);
    set local role authenticated;
    r := public.bank_period_add(acct, s_a, date '2026-10-01', date '2026-10-31', 'リハーサル');
    p1 := (r ->> 'period_id')::uuid;
    res := res || jsonb_build_object('C1_add_ok', r -> 'ok', 'C1_sales_corp_matches_store', (r ->> 'sales_corporation_id')::uuid = c_a);
    if s_b is not null then
      r := public.bank_period_add(acct, s_b, date '2026-11-10', null, 'リハーサル（別法人の店舗）');
      res := res || jsonb_build_object('C2_add_other_corp_store_ok', r -> 'ok', 'C2_sales_corp_differs_from_owner', (r ->> 'sales_corporation_id')::uuid = c_b and c_b <> c_a);
    end if;
    begin perform public.bank_period_add(acct, s_a, date '2026-10-31', date '2026-11-02', 'リハーサル（重なる）'); res := res || jsonb_build_object('C3_overlap_rejected', false); exception when others then res := res || jsonb_build_object('C3_overlap_rejected', sqlerrm like '%重なります%'); end;
    select count(*) into n from public.bank_period_preview(acct);
    res := res || jsonb_build_object('C4_preview_rows', n, 'C4_preview_boundary', (select jsonb_agg(boundary_kind order by txn_date) from public.bank_period_preview(acct)));
    r := public.bank_period_apply(acct, 'リハーサル');
    res := res || jsonb_build_object('C5_apply', r - 'account_id');
    begin perform public.bank_account_assign_store(acct, s_a, 'リハーサル'); res := res || jsonb_build_object('C6_bulk_assign_rejected', false); exception when others then res := res || jsonb_build_object('C6_bulk_assign_rejected', sqlerrm like '%期間のある口座%'); end;
    begin perform public.bank_period_apply_all('リハーサル'); res := res || jsonb_build_object('C7_apply_all_by_ceo_rejected', false); exception when others then res := res || jsonb_build_object('C7_apply_all_by_ceo_rejected', true); end;
    reset role;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
    r := public.bank_period_apply_all('リハーサル（サービスロール）');
    res := res || jsonb_build_object('C8_apply_all_service', r - 'per_account');
    res := res || jsonb_build_object('C9_tx_after', (select jsonb_agg(jsonb_build_object('d', txn_date, 'assigned', store_id is not null, 'sales_corp_is_store_corp', corporation_id = public.store_corporation_on(store_id, txn_date)) order by txn_date) from public.bank_transactions where bank_account_id = acct),
       'C9_facts_unchanged', (select bool_and(counts_as_sales_deposit and tx_kind = 'atm_deposit' and match_status = 'verified') from public.bank_transactions where bank_account_id = acct),
       'C9_history_rows', (select count(*) from public.bank_account_store_period_history where bank_account_id = acct));
  end;
"""
    return mid

kind = (sys.argv[1] if len(sys.argv) > 1 else 'A').upper()
body = "do $__r__$" + COMMON + scenario(kind) + "\n  raise exception '#S8#%', res::text;\nend\n$__r__$;"
body = body.replace('__G__', G_MD5).replace('__D__', D_MD5).replace('__P__', P_MD5).replace('__S8__', S8).replace('__RB8__', RB8)
for t in ('$__s8__$', '$__rb8__$', '$__r__$'): assert t not in S8 + RB8
pat = open(os.path.expanduser('~/.config/ns-portal/supabase_pat')).read().strip()
req = urllib.request.Request('https://api.supabase.com/v1/projects/uuvsxzhpxtghojoubjcc/database/query', data=json.dumps({'query': body}).encode(), headers={'Authorization': 'Bearer ' + pat, 'Content-Type': 'application/json', 'User-Agent': 'curl/8'})
try:
    urllib.request.urlopen(req, timeout=600).read(); print('想定外: 例外で終わらず成功（書き込みが残った可能性）'); sys.exit(2)
except urllib.error.HTTPError as e:
    raw = e.read().decode()
try: msg = json.loads(raw).get('message', raw)
except Exception: msg = raw
m = re.search(r'#S8#(\{.*\})', msg, re.S)
if not m: print('失敗:'); print(msg[:3000]); sys.exit(1)
print('リハーサル %s（実環境・必ず巻き戻し済み）' % kind)
for k, v in json.loads(m.group(1)).items(): print(k, json.dumps(v, ensure_ascii=False)[:900])
