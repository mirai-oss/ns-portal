-- 【下書き】予定をずらす試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）。赤い文章の S1〜S6・R1〜R2 がすべて OK なら合格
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
do $t$ declare v_res text := ''; v_ok boolean; r record; v_n int;
begin
  -- S1 9本とも新しい予定になっている
  select count(*) into v_n from (values ('slack-link-sync','1-59/10 * * * *'), ('user-corporations-autoadd','2-59/10 * * * *'), ('onboarding-auto-sweep','4-59/10 * * * *'), ('hq-task-done-sweep','6-59/10 * * * *'), ('hr-form-apply-retry','7-59/10 * * * *'), ('ui-job-verify-sweep','8-59/10 * * * *'), ('recruit-notice-sweep','1-59/5 * * * *'), ('hq-task-completions','2-59/5 22-23,0-14 * * *'), ('google-calendar-travel-notify','4-59/5 * * * *')) t(n, s) join cron.job j on j.jobname = t.n and j.schedule = t.s and j.active;
  v_res := v_res || 'S1=' || case when v_n = 9 then 'OK' else 'NG(' || v_n || ')' end || ' ';
  -- S2 呼ぶ関数は変わっていない（commandに元の関数名が残る）
  select count(*) into v_n from cron.job j where j.jobname in ('slack-link-sync', 'user-corporations-autoadd', 'onboarding-auto-sweep', 'hq-task-done-sweep', 'hr-form-apply-retry', 'ui-job-verify-sweep', 'recruit-notice-sweep', 'hq-task-completions', 'google-calendar-travel-notify') and j.command ~ 'public\.[a-z_]+\(|net\.|select ';
  v_res := v_res || 'S2=' || case when v_n = 9 then 'OK' else 'NG' end || ' ';
  -- S3 触らない物は変わっていない
  v_ok := exists (select 1 from cron.job where jobname = 'onboarding-open-missing' and schedule = '3-59/10 * * * *')
      and exists (select 1 from cron.job where jobname = 'hq-parents-refresh' and schedule = '* * * * *');
  v_res := v_res || 'S3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S4 順番: 17(:01)→39(:04)／法人の自動追加(:32)が8:35の確認より前
  v_ok := exists (select 1 from cron.job where jobname = 'slack-link-sync' and schedule like '1-59/10%')
      and exists (select 1 from cron.job where jobname = 'onboarding-auto-sweep' and schedule like '4-59/10%')
      and exists (select 1 from cron.job where jobname = 'user-corporations-autoadd' and schedule like '2-59/10%')
      and exists (select 1 from cron.job where jobname = 'user-corporations-check' and schedule = '35 23 * * *');
  v_res := v_res || 'S4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S5 本部タスクの3本が同じ分に重ならない（66=:06系、63=:02系、64=毎分は除く）
  v_ok := exists (select 1 from cron.job where jobname = 'hq-task-done-sweep' and schedule like '6-59/10%')
      and exists (select 1 from cron.job where jobname = 'hq-task-completions' and schedule like '2-59/5 22-23,0-14%');
  v_res := v_res || 'S5=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S6 確認（想定の予定と違えば止まる）が働く: 適用後は「元の予定」の物が1本も無い＝もう一度適用しようとすると確認で止まる
  select count(*) into v_n from (values ('slack-link-sync','*/10 * * * *'), ('user-corporations-autoadd','*/10 * * * *'), ('onboarding-auto-sweep','*/10 * * * *'), ('hq-task-done-sweep','*/10 * * * *'), ('hr-form-apply-retry','*/10 * * * *'), ('ui-job-verify-sweep','*/10 * * * *'), ('recruit-notice-sweep','*/5 * * * *'), ('hq-task-completions','*/5 22-23,0-14 * * *'), ('google-calendar-travel-notify','*/5 * * * *')) t(n, s) join cron.job j on j.jobname = t.n and j.schedule = t.s;
  v_res := v_res || 'S6=' || case when v_n = 0 then 'OK' else 'NG' end || ' ';
  create temp table _s(v text); insert into _s values (v_res);
end $t$;
select cron.alter_job((select jobid from cron.job where jobname = 'slack-link-sync'), schedule := '*/10 * * * *');   -- Slack連携の同期。39の前に動かす
select cron.alter_job((select jobid from cron.job where jobname = 'user-corporations-autoadd'), schedule := '*/10 * * * *');   -- 法人の自動追加。毎朝8:35の確認(:35)の前に :32 で動く
select cron.alter_job((select jobid from cron.job where jobname = 'onboarding-auto-sweep'), schedule := '*/10 * * * *');   -- 入社の自動処理。17(:01)の3分後
select cron.alter_job((select jobid from cron.job where jobname = 'hq-task-done-sweep'), schedule := '*/10 * * * *');   -- 本部タスク(完了の掃除)。64・63と同じ分にならない
select cron.alter_job((select jobid from cron.job where jobname = 'hr-form-apply-retry'), schedule := '*/10 * * * *');   -- 人事フォームの再試行
select cron.alter_job((select jobid from cron.job where jobname = 'ui-job-verify-sweep'), schedule := '*/10 * * * *');   -- 画面作業の結果確認
select cron.alter_job((select jobid from cron.job where jobname = 'recruit-notice-sweep'), schedule := '*/5 * * * *');   -- 求人の通知（応募・メッセージは止めない。遅れは最大4分）
select cron.alter_job((select jobid from cron.job where jobname = 'hq-task-completions'), schedule := '*/5 22-23,0-14 * * *');   -- 本部タスクの完了通知
select cron.alter_job((select jobid from cron.job where jobname = 'google-calendar-travel-notify'), schedule := '*/5 * * * *');   -- カレンダーの出発前通知（今から31分先までを見る作りで、分がずれても結果は同じ）
do $t$ declare v_res text := ''; v_n int; v_s text;
begin
  select v into v_s from _s;
  select count(*) into v_n from (values ('slack-link-sync','*/10 * * * *'), ('user-corporations-autoadd','*/10 * * * *'), ('onboarding-auto-sweep','*/10 * * * *'), ('hq-task-done-sweep','*/10 * * * *'), ('hr-form-apply-retry','*/10 * * * *'), ('ui-job-verify-sweep','*/10 * * * *'), ('recruit-notice-sweep','*/5 * * * *'), ('hq-task-completions','*/5 22-23,0-14 * * *'), ('google-calendar-travel-notify','*/5 * * * *')) t(n, s) join cron.job j on j.jobname = t.n and j.schedule = t.s and j.active;
  v_res := v_res || 'R1=' || case when v_n = 9 then 'OK' else 'NG(' || v_n || ')' end || ' ';
  v_res := v_res || 'R2=' || case when exists (select 1 from cron.job where jobname = 'onboarding-open-missing' and schedule = '3-59/10 * * * *') then 'OK' else 'NG' end || ' ';
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S6 と R1〜R2 がすべて OK なら合格）: % ／ %', v_s, v_res;
end $t$;
