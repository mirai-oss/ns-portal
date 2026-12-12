-- 戻し: 先に GAS のスクリプトプロパティ ACCOUNTS_BACKEND を削除（シートに戻る）してから実行する
begin;
drop table if exists public.dash_invites;
drop table if exists public.dash_accounts;
drop function if exists public.dash_accounts_touch();
commit;
