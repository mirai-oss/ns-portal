-- 画面のリアルタイム更新 段4: ホームの「最近の動き」（hq_task_activity を読む）を合図で更新するための合図トリガー（ns:tasks）
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。戻し方: ROLLBACK（drop trigger）。
select public.ns_rt_attach('public.hq_task_activity', 'ns:tasks');
