-- 2026-12-12 担当C: 請求書の二重登録防止（「登録中」の印）。mf-journal の create が使う。
-- 付けるだけの列追加（既存の動作は変えない）。戻し: 下の ROLLBACK。
begin;
alter table public.invoices add column if not exists mf_registering_at timestamptz;
alter table public.invoices add column if not exists mf_registering_by uuid;
commit;
-- ROLLBACK: alter table public.invoices drop column if exists mf_registering_at, drop column if exists mf_registering_by;
