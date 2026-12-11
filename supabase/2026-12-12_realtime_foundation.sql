-- 画面のリアルタイム更新（管理ボード19番）段0: 土台
-- 方式: 「中身のない合図」だけを private チャンネルで配る。受けた画面が今までどおりの RPC で取り直す。
--   ・合図に載せるのは何も無し（空の JSON）。氏名・金額・ID・件数は一切載せない。
--   ・誰に何が見えるかは、今までどおり各 RPC が決める（この SQL は読む権限を一切変えない）。
-- 追加するもの（既存のテーブル・関数・ポリシー・トリガーは変更しない）:
--   1. public.ns_rt_signal()      … 文（ステートメント）単位のトリガー用の共通関数。失敗しても元の保存を止めない。
--   2. public.ns_rt_attach(...)   … 画面の担当がテーブルに合図トリガーを付ける道具（postgres だけ実行可）。
--   3. realtime.messages の受信ポリシー 1 本 … ログイン済み(authenticated)が話題名 'ns:' で始まる合図だけ受信可。
--      INSERT ポリシーは作らない（画面からは合図を送れない）。未ログイン(anon)は受信できない。
-- 戻し方: 2026-12-12_realtime_foundation_ROLLBACK.sql（付けたトリガーは先に drop trigger）。

-- 1. 共通のトリガー関数
create or replace function public.ns_rt_signal()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, realtime
as $$
declare
  v_topic text := tg_argv[0];
begin
  -- 合図の失敗で元の保存を止めない（必須）。話題名が 'ns:' で始まらないものは送らない。
  begin
    if v_topic is not null and v_topic like 'ns:%' then
      perform realtime.send('{}'::jsonb, 'changed', v_topic, true);
    end if;
  exception when others then
    null;
  end;
  return null;
end;
$$;

revoke all on function public.ns_rt_signal() from public, anon, authenticated;

comment on function public.ns_rt_signal() is
  '画面のリアルタイム更新(管理ボード19): 変更があったことだけを空の合図で配る。文単位トリガー用。例外は握りつぶす。';

-- 2. トリガーを付ける道具（SQL を実行する担当が使う。画面側からは呼べない）
create or replace function public.ns_rt_attach(p_table regclass, p_topic text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_name text;
begin
  if p_topic is null or p_topic !~ '^ns:[a-z0-9_]+$' then
    raise exception 'topic must look like ns:name (got %)', p_topic;
  end if;
  v_name := 'ns_rt_' || substr(md5(p_table::text || '|' || p_topic), 1, 12);
  execute format('drop trigger if exists %I on %s', v_name, p_table);
  execute format(
    'create trigger %I after insert or update or delete on %s for each statement execute function public.ns_rt_signal(%L)',
    v_name, p_table, p_topic);
end;
$$;

revoke all on function public.ns_rt_attach(regclass, text) from public, anon, authenticated;

comment on function public.ns_rt_attach(regclass, text) is
  '指定テーブルに文単位の合図トリガーを付ける（付け直し可）。外すときは drop trigger（名前は ns_rt_ + 12桁）。';

-- 3. 受信ポリシー（SELECT のみ・1本）
drop policy if exists ns_rt_receive_signals on realtime.messages;
create policy ns_rt_receive_signals on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) like 'ns:%'
  );
