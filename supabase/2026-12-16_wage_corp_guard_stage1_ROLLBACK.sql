-- 戻し: 賃金の会社つきの窓口と守りの関数を消す（今ある hr_* の関数・画面には影響しない）
begin;
drop function if exists public.hr_save_wage_c(uuid, uuid, text, integer, uuid, integer, integer, date, uuid);
drop function if exists public.hr_pay_change_request_c(uuid, uuid, text, jsonb, date, text, text, uuid);
drop function if exists public.hr_pay_change_review_c(uuid, uuid, boolean, text, uuid, boolean, text);
drop function if exists public.hr_wage_external_request_c(uuid, uuid, text, uuid);
drop function if exists public.hr_set_fixed_ot_c(uuid, uuid, text, integer, integer);
drop function if exists public.corp_log_if_ok(jsonb, text, uuid, text, text, jsonb);
drop function if exists public.corp_wage_guard(uuid, uuid);
drop function if exists public.corp_wage_target(text, uuid, date);
drop function if exists public.corp_user_main(uuid, date);
commit;
