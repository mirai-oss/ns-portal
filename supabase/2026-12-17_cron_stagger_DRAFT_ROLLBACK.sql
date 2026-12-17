-- 【下書き】2026-12-17_cron_stagger_DRAFT.sql の戻し（元の予定に戻す）
begin;
select cron.alter_job((select jobid from cron.job where jobname = 'slack-link-sync'), schedule := '*/10 * * * *');   -- Slack連携の同期。39の前に動かす
select cron.alter_job((select jobid from cron.job where jobname = 'user-corporations-autoadd'), schedule := '*/10 * * * *');   -- 法人の自動追加。毎朝8:35の確認(:35)の前に :32 で動く
select cron.alter_job((select jobid from cron.job where jobname = 'onboarding-auto-sweep'), schedule := '*/10 * * * *');   -- 入社の自動処理。17(:01)の3分後
select cron.alter_job((select jobid from cron.job where jobname = 'hq-task-done-sweep'), schedule := '*/10 * * * *');   -- 本部タスク(完了の掃除)。64・63と同じ分にならない
select cron.alter_job((select jobid from cron.job where jobname = 'hr-form-apply-retry'), schedule := '*/10 * * * *');   -- 人事フォームの再試行
select cron.alter_job((select jobid from cron.job where jobname = 'ui-job-verify-sweep'), schedule := '*/10 * * * *');   -- 画面作業の結果確認
select cron.alter_job((select jobid from cron.job where jobname = 'recruit-notice-sweep'), schedule := '*/5 * * * *');   -- 求人の通知（応募・メッセージは止めない。遅れは最大4分）
select cron.alter_job((select jobid from cron.job where jobname = 'hq-task-completions'), schedule := '*/5 22-23,0-14 * * *');   -- 本部タスクの完了通知
select cron.alter_job((select jobid from cron.job where jobname = 'google-calendar-travel-notify'), schedule := '*/5 * * * *');   -- カレンダーの出発前通知（今から31分先までを見る作りで、分がずれても結果は同じ）
commit;
