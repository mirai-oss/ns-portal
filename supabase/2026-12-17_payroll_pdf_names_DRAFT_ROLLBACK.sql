-- 【下書き】2026-12-17_payroll_pdf_names_DRAFT.sql の戻し
begin;
drop function if exists public.payroll_pdf_names(text, uuid[]);
commit;
