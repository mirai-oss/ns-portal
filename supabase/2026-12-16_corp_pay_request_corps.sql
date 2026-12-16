-- 24番 F②（続き）: 変更申請の一覧で、賃金・口座の申請が「どの会社のものか」を表示するための読み取り専用の関数。【下書き・未適用】
-- 会社の決め方は新しく作らない: hr_pay_change_review_c と同じ（賃金＝corp_wage_target(契約, 本人, 適用開始日) ／ 口座＝corp_user_main(本人, 今日)）。
-- 見られるのは、承認する人（有効な master / CEO / HQ）だけ。画面は変更申請（requests.html）の一覧で、会社名を出すのに使う。
begin;
create or replace function public.corp_pay_request_corps(p_ids uuid[])
returns table(request_id uuid, corporation_id uuid, corp_code text, corp_name text)
language sql stable security definer set search_path = public as $$
  select q.id, t.cid, c.corp_code, coalesce(c.display_name, c.name)
    from profile_change_requests q
    cross join lateral (select case when q.field = 'wage'
        then public.corp_wage_target(q.payload ->> 'contract_id', q.user_id, q.effective_date)
        else public.corp_user_main(q.user_id, current_date) end as cid) t
    left join corporations c on c.id = t.cid
   where q.id = any(p_ids) and q.field in ('wage', 'bank_account') and public.bank_ledger_admin()
$$;
revoke all on function public.corp_pay_request_corps(uuid[]) from public, anon;
grant execute on function public.corp_pay_request_corps(uuid[]) to authenticated, service_role;
commit;
