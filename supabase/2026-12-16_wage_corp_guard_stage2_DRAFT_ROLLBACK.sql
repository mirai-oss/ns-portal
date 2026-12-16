-- 第2段階の戻し: 見張りを消し、_core を元の名前に戻す（実行権は元のまま・見張りの実行権は引き継がない）
begin;
drop function if exists public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb);
drop function if exists public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean);
drop function if exists public.onboarding_wage_decide(uuid, boolean, text, uuid, text);
drop function if exists public.hr_approval_act(uuid, text, text, uuid, jsonb);
drop function if exists public.review_profile_change_request(uuid, boolean, text);
alter function public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean) rename to onboarding_wage_submit;
alter function public.onboarding_wage_decide_core(uuid, boolean, text, uuid, text) rename to onboarding_wage_decide;
alter function public.hr_approval_act_core(uuid, text, text, uuid, jsonb) rename to hr_approval_act;
alter function public.review_profile_change_request_core(uuid, boolean, text) rename to review_profile_change_request;
grant execute on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean), public.onboarding_wage_decide(uuid, boolean, text, uuid, text),
  public.hr_approval_act(uuid, text, text, uuid, jsonb), public.review_profile_change_request(uuid, boolean, text) to authenticated, service_role;
drop function if exists public.corp_approval_target(uuid);
drop function if exists public.corp_rows_target(jsonb, text);
drop function if exists public.corp_guard_actor(uuid, uuid);
drop function if exists public.corp_ids_of(uuid);
commit;
