-- 24番 D① 第3段階 3c（一覧の絞り込み）: 自分が扱える会社の人だけ返す  2026-12-16 担当D  ※下書き・未適用（司令塔の確認 → 社長の OK の後に適用）
-- 対象（3本を絞る。引数・戻り値・実行権は同じ。画面の変更なし）:
--   cash_handoff_targets_raw（現金手渡しの対象・cash_handoff_targets はこれを呼ぶので自然に絞られる）／cash_handoff_wage_holds／payroll_month_methods
-- 画面から閉じる2本（中身も名前も変えず、authenticated の実行権を外すだけ）: payroll_corp_users／pay_transfer_pending_holds
--   どちらも振込の安全確認の土台で、呼び出し元（振込の準備・固定・見張りの関数）はすべて SECURITY DEFINER（持ち主 postgres）。画面・他リポジトリ・実行の統計（authenticated）からの直接の呼び出しは0件。
--   「空を返して絞る」と、保留の人0人・口座の控えなしと静かに通り、止めるべき振込が止まらない側に倒れるため、絞らずに閉じる。
-- 変えない2本: payroll_monthly_user_ids（マスターだけ）／payroll_month_payment_status（本部・社長・マスターだけ・1人ずつ）。
--   どちらも呼べるのは4法人すべてを扱える人だけで、いま絞っても誰の見え方も変わらないため。会社を限った本部の人ができたときに、あらためて絞る。
-- 方式: 元の関数を __impl に改名（画面・匿名から呼べない）→ 同じ名前・引数・戻り値の入口が、元の結果を「自分が扱える会社の人」に絞って返す。元の中身は無変更。
-- 絞り方は 3b と同じ決まり: 「その人のその月の給与の会社（＋現金手渡しは記録の契約の会社）のうち、1つでも操作者が扱えれば見せる」。
--   会社が分からない行は、見せる（判断できないものを隠さない）。ログインなし（サーバー・自動処理）は絞らない。
-- ・cash_handoff_wage_holds の stop_contract_ids（会社単位の「止め」）は絞らない: 止めの表示を隠すと、止まっている会社の現金手渡しが画面で通ってしまうため。
-- ・cash_handoff_wage_holds の hold_user_ids／hold_pairs は、「その人が見える（給与の会社）」または「その月の現金手渡しの一覧に見える記録がある（記録の契約の会社）」ときに残す（迷うときは残す側）。一覧に見える人の保留の印が消えて、手渡しできるように見えるのを防ぐ。
-- ・記録は残さない（一覧は読み取りで、読み取り専用の呼び出しでも動くようにするため）。
begin;

-- 1) 補助
create or replace function public.payroll_actor_corps() returns uuid[] language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then null
              else coalesce(array(select uc.corporation_id from public.user_corporations uc where uc.user_id = auth.uid()
                                   and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)), '{}'::uuid[]) end $$;
revoke all on function public.payroll_actor_corps() from public, anon, authenticated;
grant execute on function public.payroll_actor_corps() to service_role;

create or replace function public.payroll_actor_sees_person(p_user uuid, p_ym text) returns boolean language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then true
              when cardinality(public.payroll_person_corps(p_user, p_ym)) = 0 then true
              else public.payroll_person_corps(p_user, p_ym) && public.payroll_actor_corps() end $$;
revoke all on function public.payroll_actor_sees_person(uuid, text) from public, anon, authenticated;
grant execute on function public.payroll_actor_sees_person(uuid, text) to service_role;

create or replace function public.payroll_actor_sees_cash_row(p_user uuid, p_ym text, p_contract text) returns boolean language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then true
              when cardinality(public.payroll_cash_corps(p_user, p_ym, p_contract)) = 0 then true
              else public.payroll_cash_corps(p_user, p_ym, p_contract) && public.payroll_actor_corps() end $$;
revoke all on function public.payroll_actor_sees_cash_row(uuid, text, text) from public, anon, authenticated;
grant execute on function public.payroll_actor_sees_cash_row(uuid, text, text) to service_role;

-- 2) 元の関数を改名して画面から隠す
alter function public.cash_handoff_targets_raw(text) rename to cash_handoff_targets_raw__impl;
revoke all on function public.cash_handoff_targets_raw__impl(text) from public, anon, authenticated;
alter function public.cash_handoff_wage_holds(text) rename to cash_handoff_wage_holds__impl;
revoke all on function public.cash_handoff_wage_holds__impl(text) from public, anon, authenticated;
alter function public.payroll_month_methods(text) rename to payroll_month_methods__impl;
revoke all on function public.payroll_month_methods__impl(text) from public, anon, authenticated;

-- 3) 入口（同じ名前・同じ引数・同じ戻り値・同じ性質）
create or replace function public.cash_handoff_targets_raw(p_year_month text)
returns table(user_id uuid, name text, store_id uuid, amount numeric, is_active boolean, contract_id text, corp_name text)
language sql volatile security definer set search_path = public as $$
  select r.user_id, r.name, r.store_id, r.amount, r.is_active, r.contract_id, r.corp_name
    from public.cash_handoff_targets_raw__impl(p_year_month) r
   where public.payroll_actor_sees_cash_row(r.user_id, p_year_month, r.contract_id) $$;

create or replace function public.cash_handoff_wage_holds(p_year_month text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r jsonb; v_vis uuid[];
begin
  r := public.cash_handoff_wage_holds__impl(p_year_month);
  if auth.uid() is null then return r; end if;
  -- この月の現金手渡しの一覧に見える人（記録の契約の会社でだけ見える人も含む）
  select coalesce(array_agg(distinct t.user_id), '{}'::uuid[]) into v_vis
    from public.cash_handoff_targets_raw__impl(p_year_month) t
   where public.payroll_actor_sees_cash_row(t.user_id, p_year_month, t.contract_id);
  return jsonb_set(jsonb_set(r, '{hold_user_ids}',
           coalesce((select jsonb_agg(x) from jsonb_array_elements(coalesce(r -> 'hold_user_ids', '[]'::jsonb)) x
                      where public.payroll_actor_sees_person((x #>> '{}')::uuid, p_year_month) or (x #>> '{}')::uuid = any(v_vis)), '[]'::jsonb)),
           '{hold_pairs}',
           coalesce((select jsonb_agg(h) from jsonb_array_elements(coalesce(r -> 'hold_pairs', '[]'::jsonb)) h
                      where public.payroll_actor_sees_cash_row((h ->> 'user_id')::uuid, p_year_month, h ->> 'contract_id') or (h ->> 'user_id')::uuid = any(v_vis)), '[]'::jsonb));
end $$;

create or replace function public.payroll_month_methods(p_year_month text)
returns table(user_id uuid, method text, status text)
language sql stable security definer set search_path = public as $$
  select m.user_id, m.method, m.status from public.payroll_month_methods__impl(p_year_month) m
   where public.payroll_actor_sees_person(m.user_id, p_year_month) $$;

-- 4) 実行権: 元の関数と同じ
revoke all on function public.cash_handoff_targets_raw(text) from public, anon;
grant execute on function public.cash_handoff_targets_raw(text) to authenticated, service_role;
revoke all on function public.cash_handoff_wage_holds(text) from public, anon;
grant execute on function public.cash_handoff_wage_holds(text) to authenticated, service_role;
revoke all on function public.payroll_month_methods(text) from public, anon;
grant execute on function public.payroll_month_methods(text) to authenticated, service_role;
-- 画面から閉じる（呼び出し元は SECURITY DEFINER なので、内部の動きは変わらない）。service_role は残す
revoke execute on function public.payroll_corp_users(text, uuid) from public, anon, authenticated;
revoke execute on function public.pay_transfer_pending_holds(text, uuid) from public, anon, authenticated;
grant execute on function public.payroll_corp_users(text, uuid) to service_role;
grant execute on function public.pay_transfer_pending_holds(text, uuid) to service_role;

commit;
