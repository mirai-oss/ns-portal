-- 画面のリアルタイム更新（担当A・経営ダッシュボード 入金管理）: レジ金差異(deposit_variances)が変わったら合図(ns:deposit)を出す
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。合図は中身なし（画面が取り直す）。戻し方: ROLLBACK（drop trigger）。
select public.ns_rt_attach('public.deposit_variances', 'ns:deposit');
