-- 画面のリアルタイム更新: 「合図を受け取れる人」を社内の役職だけに絞る（外部アカウント対応の前提・担当F）
-- 背景: これまでの受信ポリシー ns_rt_receive_signals は「ログイン済みなら誰でも ns: の合図を受け取れる」形だった。
--       本物の委託先（社外）アカウントを運用する前に、「社内の役職（CEO/HQ/TEAM/TENCHO/SHAIN/AL）で、無効でない人」だけに絞る。
--       合図は中身が空（{}）なので内容は漏れないが、「どの表がいつ動いたか」が社外に分かるのを防ぐ。
-- 変えるもの（データは触らない）:
--   ① 関数 public.ns_rt_receive_allowed(topic) を新設（社内役職＋有効なアカウントだけ true。社外・役職なし・無効・未ログインは false）
--   ② 受信ポリシー ns_rt_receive_signals を「ns: の話題＋broadcast＋ns_rt_receive_allowed」に作り直す
--   ③ presence の話題 ns:presence:tasks も同じ条件（社内役職）に揃える（今は「有効な利用者」なら誰でも入れた）
-- 社外の人に特定の話題だけ見せたいときは、ns_rt_receive_allowed の case に1行足す（足さない限り何も届かない）。
-- 今のアカウントへの影響: 有効な 144 人は全員が社内役職（AL/CEO/HQ/SHAIN/TEAM/TENCHO）なので、受け取りは今まで通り。無効にしたアカウントは受け取れなくなる。
-- 戻し方: 2026-12-13_realtime_receive_internal_only_ROLLBACK.sql
create or replace function public.ns_rt_receive_allowed(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case
    when auth.uid() is null then false
    when exists (
      select 1 from public.users u
       where u.id = auth.uid() and u.is_active
         and (u.is_master or u.role in ('CEO','HQ','TEAM','TENCHO','SHAIN','AL'))
    ) then true                                  -- 社内の有効なアカウントは ns: の話題すべて
    else false                                   -- 社外・役職なし・無効は何も届かない（話題ごとの許可は、ここに when を足す）
  end;
$$;
revoke all on function public.ns_rt_receive_allowed(text) from public, anon;
grant execute on function public.ns_rt_receive_allowed(text) to authenticated;
comment on function public.ns_rt_receive_allowed(text) is
  '合図(broadcast)を受け取れるか。社内の役職＋有効なアカウントだけ true。社外の人に話題を見せるときはこの関数に when を足す。';

drop policy if exists ns_rt_receive_signals on realtime.messages;
create policy ns_rt_receive_signals on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) like 'ns:%'
    and public.ns_rt_receive_allowed((select realtime.topic()))
  );

-- presence の話題（ns:presence:tasks）も社内役職に揃える（invoices は従来どおり社長・本部・マスターだけ）
create or replace function public.ns_rt_topic_allowed(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case p_topic
    when 'ns:presence:invoices' then public._is_request_admin()
    when 'ns:presence:tasks'    then public.ns_rt_receive_allowed(p_topic)
    else false
  end;
$$;
