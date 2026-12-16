-- 第2段階の適用前の確認（見るだけ・何も変えません）。結果は1行。
--   p_wage_requests = 承認待ちの賃金・口座の申請 ／ p_approval_cases = 承認待ちの共通承認 ／ p_onboarding_wage = 承認待ちの入社時の賃金
--   blocked_people = 賃金を扱える役割（社長・本部・マスター）なのに、会社を1つも持たない人（適用後に止まる人）
-- 0 が並んでいれば、適用してよい状態です（作業の途中のものが無い）。
select
  (select count(*) from profile_change_requests where status = 'pending' and field in ('wage', 'bank_account')) as p_wage_requests,
  (select count(*) from approval_cases where status in ('pending', 'returned')) as p_approval_cases,
  (select count(*) from onboarding_wage_requests where status = 'pending') as p_onboarding_wage,
  (select count(*) from users u
    where u.is_active and (u.role in ('CEO', 'HQ') or u.is_master)
      and not exists (select 1 from user_corporations uc where uc.user_id = u.id and uc.valid_from <= current_date
                         and (uc.valid_to is null or uc.valid_to >= current_date))) as blocked_people;
