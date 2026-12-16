-- 戻し方（3c）: 入口を消して、元の関数の名前を戻す。補助関数も消す。
begin;
drop function if exists public.cash_handoff_targets_raw(text);
alter function public.cash_handoff_targets_raw__impl(text) rename to cash_handoff_targets_raw;
grant execute on function public.cash_handoff_targets_raw(text) to authenticated, service_role;
drop function if exists public.cash_handoff_wage_holds(text);
alter function public.cash_handoff_wage_holds__impl(text) rename to cash_handoff_wage_holds;
grant execute on function public.cash_handoff_wage_holds(text) to authenticated, service_role;
drop function if exists public.payroll_month_methods(text);
alter function public.payroll_month_methods__impl(text) rename to payroll_month_methods;
grant execute on function public.payroll_month_methods(text) to authenticated, service_role;
drop function if exists public.payroll_corp_users(text, uuid);
alter function public.payroll_corp_users__impl(text, uuid) rename to payroll_corp_users;
grant execute on function public.payroll_corp_users(text, uuid) to authenticated, service_role;
drop function if exists public.payroll_actor_sees_cash_row(uuid, text, text);
drop function if exists public.payroll_actor_sees_person(uuid, text);
drop function if exists public.payroll_actor_corps();
commit;
