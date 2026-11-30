-- 2026-12-01_approval_slack.sql の戻し。先に Slack への通知を止めるだけなら
--   update public.app_settings set value = '{"cost_transfer": false, "expense": false}'::jsonb where key = 'approval_slack';
-- 以下は仕組みごと外す（申請・承認のデータは消さない）
begin;
drop trigger if exists approval_slack_cost on public.cost_transfer_requests;
drop trigger if exists approval_slack_expense on public.expense_requests;
drop function if exists public.approval_slack_send_test(text,uuid);
drop function if exists public.approval_slack_test_row(uuid);
drop function if exists public.approval_slack_receipts(uuid,uuid);
drop function if exists public.approval_slack_decide(text,uuid,uuid,text,text);
drop function if exists public.approval_slack_expense_trg();
drop function if exists public.approval_slack_cost_trg();
drop function if exists public.approval_slack_push(text,jsonb,text,boolean);
drop function if exists public.approval_slack_render(text,jsonb,text,uuid);
drop function if exists public.approval_slack_yen(numeric);
drop function if exists public.approval_slack_esc(text,int);
drop function if exists public.approval_slack_on(text);
drop table if exists public.approval_slack_tests;
drop table if exists public.approval_slack_posts;
delete from public.app_settings where key = 'approval_slack';
-- 経費の 3 関数の実行権限は戻さない（ログイン無しで呼べる状態に戻す必要はない）。戻す必要がある場合のみ:
--   grant execute on function public.expense_submit(uuid), public.expense_approve(uuid,text), public.expense_reject(uuid,text) to public, anon;
notify pgrst, 'reload schema';
commit;
