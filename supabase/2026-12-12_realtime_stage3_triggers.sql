-- 画面のリアルタイム更新（管理ボード19番）段3: 申請・承認の画面の合図トリガー
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。段1で付いた cost_transfer_requests・spot_labor_requests・hr_change_requests は変更なし。
-- 付ける先（すべて ns:approvals・文単位・中身のない合図）:
--   public.expense_requests          … 経費申請（expenses.html の自分の申請・承認待ち・全件一覧）
--   public.profile_change_requests   … 個人情報変更の申請（requests.html の履歴・承認待ち）
--   info.credential_change_requests  … ID/PW変更の申請（requests.html の履歴）
--   info.credential_new_requests     … ID/PW新規登録の申請（requests.html の履歴）
-- 戻し方: 2026-12-12_realtime_stage3_triggers_ROLLBACK.sql
select public.ns_rt_attach('public.expense_requests', 'ns:approvals');
select public.ns_rt_attach('public.profile_change_requests', 'ns:approvals');
select public.ns_rt_attach('info.credential_change_requests', 'ns:approvals');
select public.ns_rt_attach('info.credential_new_requests', 'ns:approvals');
