drop policy if exists ns_rt_presence_read on realtime.messages;
drop policy if exists ns_rt_presence_write on realtime.messages;
drop function if exists public.ns_rt_topic_allowed(text);
