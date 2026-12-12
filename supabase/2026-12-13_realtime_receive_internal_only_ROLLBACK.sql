-- 戻し方: 受信ポリシーを「ログイン済みなら ns: の合図を受け取れる」に戻し、presence の話題判定も元に戻す
drop policy if exists ns_rt_receive_signals on realtime.messages;
create policy ns_rt_receive_signals on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) like 'ns:%'
  );

create or replace function public.ns_rt_topic_allowed(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case p_topic
    when 'ns:presence:invoices' then public._is_request_admin()
    when 'ns:presence:tasks'    then exists (select 1 from public.users u where u.id = auth.uid() and u.is_active)
    else false
  end;
$$;

drop function if exists public.ns_rt_receive_allowed(text);
