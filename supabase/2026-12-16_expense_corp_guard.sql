-- 24番 F②: 経費の「提出・承認・差戻し」を、会社つきの窓口にする（依頼_処理画面を選んだ法人で絞る_2026-12-15 の決め方に沿う）
-- 【下書き・未適用】司令塔の確認 → 担当Fの画面で社長ご本人のOK → 本番で begin;…rollback; の予行 → 適用 → aclexplode 確認。
-- 既存の expense_submit / expense_approve / expense_reject は変えない（会社の確認をしたうえで、そのまま呼ぶだけの包み）。
-- 追加するもの: ①expense_corp_guard（会社の確認）②expense_submit_c ③expense_approve_c ④expense_reject_c。権限は authenticated と service_role のみ。
begin;

-- ① 会社の確認: ログイン／会社が選ばれている／（必要なら）その人がその会社を扱える／その申請がその会社のもの
create or replace function public.expense_corp_guard(p_corp uuid, p_request uuid, p_check_member boolean default true) returns void
language plpgsql security definer set search_path to 'public' as $$
declare v_corp uuid; v_found boolean;
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corp is null then raise exception '会社を選んでください'; end if;
  if coalesce(p_check_member, true) and p_corp not in (select public.my_corp_ids()) then raise exception '選んだ会社を扱う権限がありません'; end if;
  select r.corporation_id, true into v_corp, v_found from public.expense_requests r where r.id = p_request;
  if not coalesce(v_found, false) then raise exception '申請が見つかりません'; end if;
  if v_corp is null then raise exception 'この申請は会社が未設定のため、処理できません。本部に会社の設定を依頼してください'; end if;
  if v_corp <> p_corp then raise exception 'この申請は、選んだ会社のものではありません'; end if;
end $$;

-- ② 提出（申請した本人。申請の会社＝画面が決めた会社と一致することを確認。本人確認は既存の expense_submit が行う）
create or replace function public.expense_submit_c(p_corp uuid, p_request_id uuid)
returns table(channel_kind text, target text, keyword text, title text, body text)
language plpgsql security definer set search_path to 'public' as $$
begin
  perform public.expense_corp_guard(p_corp, p_request_id, false);
  return query select * from public.expense_submit(p_request_id);
  if p_corp in (select public.my_corp_ids()) then perform public.corp_log_event('expense.submit', p_corp, 'expense_request', p_request_id::text, '{}'::jsonb); end if;
end $$;

-- ③ 承認（承認者・本部。その人がその会社を扱えることも確認）
create or replace function public.expense_approve_c(p_corp uuid, p_request_id uuid, p_comment text default null)
returns table(channel_kind text, target text, keyword text, title text, body text)
language plpgsql security definer set search_path to 'public' as $$
begin
  perform public.expense_corp_guard(p_corp, p_request_id, true);
  return query select * from public.expense_approve(p_request_id, p_comment);
  perform public.corp_log_event('expense.approve', p_corp, 'expense_request', p_request_id::text, '{}'::jsonb);
end $$;

-- ④ 差戻し
create or replace function public.expense_reject_c(p_corp uuid, p_request_id uuid, p_reason text)
returns table(channel_kind text, target text, keyword text, title text, body text)
language plpgsql security definer set search_path to 'public' as $$
begin
  perform public.expense_corp_guard(p_corp, p_request_id, true);
  return query select * from public.expense_reject(p_request_id, p_reason);
  perform public.corp_log_event('expense.reject', p_corp, 'expense_request', p_request_id::text, '{}'::jsonb);
end $$;

revoke all on function public.expense_corp_guard(uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.expense_submit_c(uuid, uuid) from public, anon;
revoke all on function public.expense_approve_c(uuid, uuid, text) from public, anon;
revoke all on function public.expense_reject_c(uuid, uuid, text) from public, anon;
grant execute on function public.expense_submit_c(uuid, uuid) to authenticated, service_role;
grant execute on function public.expense_approve_c(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.expense_reject_c(uuid, uuid, text) to authenticated, service_role;
commit;
