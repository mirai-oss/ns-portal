-- 画面のリアルタイム更新（管理ボード19番）段1: 通知バッジ・本部タスク・申請の承認待ちバッジの合図トリガー
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み（ns_rt_attach）。文単位・中身のない合図だけ。
-- 付ける先:
--   ns:tasks         … hq_tasks, hq_task_steps            （tasks.html のボード）
--   ns:notifications … hq_notifications                    （portal.html / tasks.html の通知ベル）
--   ns:approvals     … cost_transfer_requests, spot_labor_requests, hr_change_requests
--                                                          （portal.html の承認待ちバッジ。申請画面は段3で追加）
-- 戻し方: 2026-12-12_realtime_stage1_triggers_ROLLBACK.sql
select public.ns_rt_attach('public.hq_tasks', 'ns:tasks');
select public.ns_rt_attach('public.hq_task_steps', 'ns:tasks');
select public.ns_rt_attach('public.hq_notifications', 'ns:notifications');
select public.ns_rt_attach('public.cost_transfer_requests', 'ns:approvals');
select public.ns_rt_attach('public.spot_labor_requests', 'ns:approvals');
select public.ns_rt_attach('public.hr_change_requests', 'ns:approvals');
