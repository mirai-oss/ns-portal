-- 3b を「止める」から「記録のみ」に戻す
begin;
create or replace function public.payroll_corp_guard_3b_enforce() returns boolean language sql stable set search_path = public as $$ select false $$;
commit;
