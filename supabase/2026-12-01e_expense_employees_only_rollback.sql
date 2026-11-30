-- 2026-12-01e の戻し
begin;
drop trigger if exists expense_employee_only on public.expense_requests;
drop function if exists public.expense_employee_only();
commit;
