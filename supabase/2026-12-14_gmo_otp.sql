-- GMOあおぞらの確認コード（メールトークン）を、社長が Slack の入力窓に入れて Mac mini に渡すための一時置き場（2026-12-14・社長依頼）。
--   書くのは slack-interact（サービスロール）、読むのは Mac mini（サービスロール）だけ。ログインユーザー・未ログインからは一切触れない。
--   コードは Mac mini が読んだ直後に消す（null）。期限は 10 分。
--   戻し方: supabase/2026-12-14_gmo_otp_rollback.sql
create table if not exists public.gmo_otp (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'waiting' check (status in ('waiting', 'submitted', 'used', 'closed')),
  code text check (code is null or code ~ '^[A-Za-z0-9]{4,12}$'),
  submitted_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
alter table public.gmo_otp enable row level security;
revoke all on public.gmo_otp from anon, authenticated;
grant select, insert, update on public.gmo_otp to service_role;
