-- 2026-12-10 店舗チャンネルへの「取り込み失敗」通知（社長依頼）。★本番未適用・適用はユーザー承認後★
--   取り込みに失敗した店舗の理由を、その店舗の Slack チャンネルへ、店長を含む社員全員のメンション付きで出す。
--   レジ締め未了が原因のときはスレッドの［レジ締め完了］ボタンで再取り込みを依頼できる。
--   送る側: ns-daily-import lib/store-import-notice.js（.env STORE_IMPORT_NOTICE=off|test|on。未設定は off）
--   ボタンの受け口: slack-interact の import.rerun.register_closed（_shared/import-rerun.ts）→ import_run_requests に積む → Mac mini が実行
-- 足すもの（既存の表・関数・行は変えない）:
--   ① 通知の種類 'import_failure'（メンション先の設定が通知の種類を参照するため）
--   ② メンション先: その店舗の社員（SHAIN）と店長（TENCHO）。＋その店舗の担当チーム長（2026-12-10 社長指示で追加。本番は直接更新済み・本部は付けない）
--   ③ import_run_requests に notify_ref（Slack のスレッドの控え。ボタンからの依頼だけに入る。nullable）
-- 【rollback】2026-12-10_import_store_notice_rollback.sql

insert into notice_types(type_key, label, emoji, channel_key, final_channel_key, date_rule, thread_fields, sort_order)
values ('import_failure', '取り込み失敗', '❌', 'hq.keiri_kanshi', null, 'event', '{status}', 200)
on conflict (type_key) do nothing;

insert into notice_mention_rules(type_key, scene, targets, note)
values ('import_failure', 'open', '[{"kind":"store_role","roles":["SHAIN","TENCHO"]},{"kind":"store_team_leader"}]', '対象店舗の社員全員（店長を含む）＋その店舗の担当チーム長')
on conflict (type_key, scene) do nothing;

alter table public.import_run_requests add column if not exists notify_ref jsonb;
comment on column public.import_run_requests.notify_ref is 'Slack のボタンから依頼したときの返信先 {channel_key, thread_ts, store, store_id, date, by}。実行後に同じスレッドへ結果を返す';

-- 確認用
--   select type_key, label from notice_types where type_key = 'import_failure';
--   select type_key, scene, targets from notice_mention_rules where type_key = 'import_failure';
--   select column_name from information_schema.columns where table_name = 'import_run_requests' and column_name = 'notify_ref';
