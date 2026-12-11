-- 画面のリアルタイム更新: Presence（いま誰がどの項目を開いている・入力中、を知らせ合う）用の受信/送信ポリシー
-- 対象: 話題が ns:presence: で始まる private チャンネルの presence だけ。既存の ns: の合図(broadcast)のポリシーは変更しない。
--   ・SELECT … authenticated が presence の状態を受け取れる（未ログイン anon は不可）
--   ・INSERT … authenticated が自分の状態を知らせられる（presence のみ。broadcast は送れない＝合図の偽造はできない）
-- 載せる中身は「項目のID・状態・表示名」だけ（画面側の約束。金額・内容は載せない）。
--   ・話題ごとに参加できる人を ns_rt_topic_allowed() で決める（話題名を知っていれば誰でも入れる作りにしない）。
--       ns:presence:invoices … 社長・本部・マスターだけ（_is_request_admin）／ ns:presence:tasks … 有効な利用者／それ以外 … 不可（話題を足すときはこの関数に1行足す）
-- 戻し方: 2026-12-13_realtime_presence_policies_ROLLBACK.sql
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
revoke all on function public.ns_rt_topic_allowed(text) from public, anon;
grant execute on function public.ns_rt_topic_allowed(text) to authenticated;

drop policy if exists ns_rt_presence_read on realtime.messages;
create policy ns_rt_presence_read on realtime.messages
  for select to authenticated
  using (realtime.messages.extension = 'presence' and (select realtime.topic()) like 'ns:presence:%' and public.ns_rt_topic_allowed((select realtime.topic())));

drop policy if exists ns_rt_presence_write on realtime.messages;
create policy ns_rt_presence_write on realtime.messages
  for insert to authenticated
  with check (realtime.messages.extension = 'presence' and (select realtime.topic()) like 'ns:presence:%' and public.ns_rt_topic_allowed((select realtime.topic())));
