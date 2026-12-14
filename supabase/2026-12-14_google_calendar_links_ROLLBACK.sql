-- 戻し用（接続情報・監査ログも消えます。Google側の許可は各自が https://myaccount.google.com/permissions から外せます）
drop table if exists public.google_calendar_oauth_states;
drop table if exists public.google_calendar_links;
drop table if exists public.google_calendar_audit;
