-- 画面のリアルタイム更新 段5: 担当Fの残りの画面（店舗・法人マスタ／コックピット／銀行取得履歴・店舗口座／店舗追加）の合図トリガー
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。合図は中身なし。テーブルが無い環境ではそのテーブルだけ飛ばす（エラーにしない）。
-- 話題: ns:masters / ns:cockpit / ns:bank / ns:storeadd。戻し方: ROLLBACK（ns_rt_ トリガーを外す）。
do $$
declare
  m record;
  v_names constant text[][] := array[
    ['corporations','ns:masters'],['corporation_aliases','ns:masters'],['stores','ns:masters'],['brands','ns:masters'],
    ['store_brand_relations','ns:masters'],['store_operation_relations','ns:masters'],['vendors','ns:masters'],
    ['vendor_roles','ns:masters'],['store_external_mappings','ns:masters'],['kd_unresolved_names','ns:masters'],
    ['corporation_bank_accounts','ns:masters'],
    ['ck_tasks','ns:cockpit'],['ck_events','ns:cockpit'],['ck_sessions','ns:cockpit'],['ck_approvals','ns:cockpit'],
    ['ck_instructions','ns:cockpit'],['ck_devices','ns:cockpit'],
    ['bank_import_files','ns:bank'],['bank_accounts','ns:bank'],['bank_account_sync_state','ns:bank'],['bank_account_store_periods','ns:bank'],
    ['store_add_requests','ns:storeadd'],['store_add_checks','ns:storeadd'],['store_add_logs','ns:storeadd']
  ];
  i int;
begin
  for i in 1 .. array_length(v_names, 1) loop
    if to_regclass('public.' || v_names[i][1]) is not null then
      perform public.ns_rt_attach(('public.' || v_names[i][1])::regclass, v_names[i][2]);
    end if;
  end loop;
end $$;
