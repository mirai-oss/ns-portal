-- 戻し: GAS側は先にスクリプトプロパティ ROLEDEF_BACKEND を削除してから実行する
drop table if exists public.dash_role_defaults;
drop function if exists public.dash_role_defaults_touch();
