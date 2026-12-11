-- 2026-12-12_realtime_foundation.sql の戻し方。
-- 先に、各画面の担当が付けたトリガーを外す（ns_rt_ で始まるトリガーの一覧は下の SELECT で確認）:
--   select event_object_table, trigger_name from information_schema.triggers where trigger_name like 'ns\_rt\_%';
--   drop trigger <trigger_name> on <table>;
drop policy if exists ns_rt_receive_signals on realtime.messages;
drop function if exists public.ns_rt_attach(regclass, text);
drop function if exists public.ns_rt_signal();
