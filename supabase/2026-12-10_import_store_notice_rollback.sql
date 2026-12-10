-- 2026-12-10_import_store_notice.sql の戻し方（通知を使っていない状態に戻す。送信済みの Slack の投稿は消えない）
delete from notice_mention_rules where type_key = 'import_failure';
delete from notice_types where type_key = 'import_failure';
alter table public.import_run_requests drop column if exists notify_ref;
