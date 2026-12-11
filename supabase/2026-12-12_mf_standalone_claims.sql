-- 2026-12-12 担当C: 単独の仕訳登録(create_standalone)の連打・二重送信防止。mf-journal だけが使う(service role)。
-- 同じ人・日付・取引先・明細の登録を2分以内にもう一度送ると断る。内容は『ハッシュ値』だけ(金額・取引先名は入らない)。
begin;
create table if not exists public.mf_standalone_claims (
  claim_key text primary key,
  created_at timestamptz not null default now()
);
alter table public.mf_standalone_claims enable row level security;   -- ポリシー無し＝画面からは読み書き不可
revoke all on public.mf_standalone_claims from anon, authenticated;
commit;
-- ROLLBACK: drop table if exists public.mf_standalone_claims;
