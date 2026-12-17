-- 【下書き・まだ流していない】同じ分に集まる定期実行を、1分ずつずらす（2026-12-17・担当B・司令塔の依頼）
--   背景: 10分おき・5分おきの約10本が、毎回同じ秒（:00,:10,:20…）に始まり、DBが遅いときに順番待ち（job startup timeout）になった。
--   やること: 9本の「予定の分」だけを変える（呼ぶ関数・間隔・時間帯は同じ）。1回に同時に始まる数が、最大12本→最大3本（毎時の固まりを除けば2本）になる。
--   変えないもの: onboarding-open-missing（もともと :03 から）／hq-parents-refresh（毎分。別の相談）／毎時の勤怠・給与（:00→:10→:20の連鎖）／日次の処理。
--   順番に頼る組み合わせ: slack-link-sync(:01) → onboarding-auto-sweep(:04) ／ user-corporations-autoadd(:32) → 毎朝8:35の確認 ／ 本部タスク3本(64=毎分・66=:06・63=:02)は同じ分にならない。
--   戻し方: 2026-12-17_cron_stagger_DRAFT_ROLLBACK.sql（元の「*/10」「*/5」に戻す）。予定の分を変えるだけなので、データは何も変わらない。
--   想定と違う予定が1つでもあれば、何も変えずに止まる（下の確認）。
begin;
do $g$ declare r record; begin
  for r in select * from (values
    ('slack-link-sync', '*/10 * * * *'),
    ('user-corporations-autoadd', '*/10 * * * *'),
    ('onboarding-auto-sweep', '*/10 * * * *'),
    ('hq-task-done-sweep', '*/10 * * * *'),
    ('hr-form-apply-retry', '*/10 * * * *'),
    ('ui-job-verify-sweep', '*/10 * * * *'),
    ('recruit-notice-sweep', '*/5 * * * *'),
    ('hq-task-completions', '*/5 22-23,0-14 * * *'),
    ('google-calendar-travel-notify', '*/5 * * * *')
  ) as t(jobname, expected) loop
    if not exists (select 1 from cron.job where jobname = r.jobname and schedule = r.expected and active) then
      raise exception '定期実行 % の今の予定が想定（%）と違います。何も変えずに止めます', r.jobname, r.expected;
    end if;
  end loop;
end $g$;
select cron.alter_job((select jobid from cron.job where jobname = 'slack-link-sync'), schedule := '1-59/10 * * * *');   -- Slack連携の同期。39の前に動かす
select cron.alter_job((select jobid from cron.job where jobname = 'user-corporations-autoadd'), schedule := '2-59/10 * * * *');   -- 法人の自動追加。毎朝8:35の確認(:35)の前に :32 で動く
select cron.alter_job((select jobid from cron.job where jobname = 'onboarding-auto-sweep'), schedule := '4-59/10 * * * *');   -- 入社の自動処理。17(:01)の3分後
select cron.alter_job((select jobid from cron.job where jobname = 'hq-task-done-sweep'), schedule := '6-59/10 * * * *');   -- 本部タスク(完了の掃除)。64・63と同じ分にならない
select cron.alter_job((select jobid from cron.job where jobname = 'hr-form-apply-retry'), schedule := '7-59/10 * * * *');   -- 人事フォームの再試行
select cron.alter_job((select jobid from cron.job where jobname = 'ui-job-verify-sweep'), schedule := '8-59/10 * * * *');   -- 画面作業の結果確認
select cron.alter_job((select jobid from cron.job where jobname = 'recruit-notice-sweep'), schedule := '1-59/5 * * * *');   -- 求人の通知（応募・メッセージは止めない。遅れは最大4分）
select cron.alter_job((select jobid from cron.job where jobname = 'hq-task-completions'), schedule := '2-59/5 22-23,0-14 * * *');   -- 本部タスクの完了通知
select cron.alter_job((select jobid from cron.job where jobname = 'google-calendar-travel-notify'), schedule := '4-59/5 * * * *');   -- カレンダーの出発前通知（今から31分先までを見る作りで、分がずれても結果は同じ）
commit;
