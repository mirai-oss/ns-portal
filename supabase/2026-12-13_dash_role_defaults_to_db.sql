-- 2026-12-13 担当A: ダッシュボードの「役職・権限ごとの既定」（旧スプレッドシート DB_権限定義）をDBへ
-- 構成: 表1つ。GAS(ダッシュボード)だけがサービスロールで読み書きする。画面(anon/authenticated)からは直接読めない。
--  dash_role_defaults : 区分(権限/役職)・名称・表示するタブ・使える機能
-- 注意: 実データはこのSQLに書かない。移行はGASの migrateRoleDefsToSupabase() がシートから直接コピーする。
-- 戻し: 2026-12-13_dash_role_defaults_to_db_ROLLBACK.sql（表を消す。GASは ROLEDEF_BACKEND を消せばシートに戻る）
begin;

create table if not exists public.dash_role_defaults (
  kind       text not null check (kind in ('権限','役職')),
  name       text not null check (name = trim(name) and length(name) between 1 and 40),
  tabs       text not null default '',
  feats      text not null default '',
  sort_order int  not null default 0,
  updated_at timestamptz not null default now(),
  primary key (kind, name)
);

alter table public.dash_role_defaults enable row level security;
revoke all on public.dash_role_defaults from public, anon, authenticated;
grant select, insert, update, delete on public.dash_role_defaults to service_role;

create or replace function public.dash_role_defaults_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists dash_role_defaults_touch on public.dash_role_defaults;
create trigger dash_role_defaults_touch before update on public.dash_role_defaults for each row execute function public.dash_role_defaults_touch();

commit;
