-- 2026-12-13 担当A: ダッシュボードのアカウント（旧スプレッドシート「アカウント」「DB_招待」）をDBへ（第1段階）
-- 構成: 表2つ。GAS(ダッシュボード)だけがサービスロールで読み書きする。画面(anon/authenticated)からは一切読めない。
--  dash_accounts : ログインID・パスワードの照合情報(ハッシュ)・表示名・権限・担当店舗・有効・メモ・表示タブ・使える機能・役職・メール・担当媒体
--  dash_invites  : 招待リンク(トークン・権限・役職・担当店舗・期限・使用済み)
-- 注意: 実データ(ID・名前・メール・ハッシュ)はこのSQLに書かない。移行はGASの migrateAccountsToSupabase_() がシートから直接コピーする。
-- 戻し: 2026-12-13_dash_accounts_to_db_ROLLBACK.sql（表を消す。GASは ACCOUNTS_BACKEND を消せばシートに戻る）
begin;

create table if not exists public.dash_accounts (
  login_id   text primary key check (login_id = trim(login_id) and length(login_id) between 1 and 64),
  pw_hash    text not null default '',
  name       text not null default '',
  role       text not null check (role in ('社長','本部','マネージャー','店舗','外販')),
  stores     text not null default '全店',
  active     boolean not null default true,
  memo       text not null default '',
  tabs       text not null default '',
  perms      text not null default '',
  position   text not null default '',
  email      text not null default '' check (email = lower(trim(email))),
  media      text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists dash_accounts_email_uq on public.dash_accounts (email) where email <> '';

create table if not exists public.dash_invites (
  token      text primary key,
  role       text not null,
  position   text not null default '',
  stores     text not null default '',
  issued_by  text not null default '',
  issued_at  timestamptz not null default now(),
  expires_at timestamptz,
  used       boolean not null default false,
  used_by    text not null default ''
);

alter table public.dash_accounts enable row level security;
alter table public.dash_invites  enable row level security;
revoke all on public.dash_accounts, public.dash_invites from public, anon, authenticated;
grant select, insert, update, delete on public.dash_accounts, public.dash_invites to service_role;

create or replace function public.dash_accounts_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists dash_accounts_touch on public.dash_accounts;
create trigger dash_accounts_touch before update on public.dash_accounts for each row execute function public.dash_accounts_touch();

commit;
