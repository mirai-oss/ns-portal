-- 【読み取りだけ】試験の前後に流して、数が同じなら取り消しで何も残っていない（2026-12-19・担当B）
select (select count(*) from payroll_finalized) as payroll_finalized, (select count(*) from profile_change_requests) as pcr, (select count(*) from approval_cases) as approval_cases,
 (select count(*) from approval_actions) as approval_actions, (select count(*) from employee_wage_settings) as wage_settings, (select count(*) from hq_tasks) as hq_tasks,
 (select count(*) from hq_task_steps) as hq_task_steps, (select count(*) from net.http_request_queue) as net_queue, (select count(*) from smaregi_contracts) as contracts,
 (select tgenabled::text from pg_trigger where tgname = 'payroll_finalized_wage_guard') as guard_trigger,
 (select count(*) from employee_wage_settings where sync_status = 'pending') as wage_sync_pending,
 (select count(*) from pg_proc where proname in ('approval_close_info','wage_block_corp') and pronamespace = 'public'::regnamespace) as close_info_and_helper_fn_count;
