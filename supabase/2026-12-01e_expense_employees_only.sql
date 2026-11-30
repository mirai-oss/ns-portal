-- 経費の申請は社員のみ（アルバイトは申請できない）  2026-12-01（担当F・社長依頼）
--   画面・公開フォーム・API のどこから送っても、アルバイトの申請は「承認待ち」にできない（DB で止める）。
--   下書きの保存や、すでにある申請の承認・差し戻しは変えない。
--   戻し方: 2026-12-01e_expense_employees_only_rollback.sql
begin;
create or replace function public.expense_employee_only() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'pending' and (tg_op = 'INSERT' or old.status is distinct from 'pending')
     and exists (select 1 from public.users where id = new.applicant_id and role = 'AL' and not coalesce(is_master, false)) then
    raise exception '経費の申請は社員のみ行えます';
  end if;
  return new;
end $$;
revoke all on function public.expense_employee_only() from public, anon, authenticated;
drop trigger if exists expense_employee_only on public.expense_requests;
create trigger expense_employee_only before insert or update on public.expense_requests
  for each row execute function public.expense_employee_only();
commit;
