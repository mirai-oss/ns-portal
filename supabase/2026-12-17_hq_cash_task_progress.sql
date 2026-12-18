-- 2026-12-17 担当E: 本部タスク「現金手渡し」の進み具合（引き出し x/n・受け渡し y/n）を返す読み取り専用の関数。
-- ・金額・署名・写真は返さない（人数と、まだの人の「名前」だけ。名前は本部タスクのチェックリストと同じもの）
-- ・見える範囲は今のままで広げない:
--     タスクが見えること（hq_task_visible）が前提。受け渡し(y)は本部タスクのチェックと同じ数なので、タスクが見える人には元から見えている。
--     引き出し(x)は、数える全員の行が「その人が今見られる行」（cash_handoff_can_write ＋ payroll_actor_sees_cash_row）のときだけ返す。
--     1人でも見られない行があれば withdraw_visible=false（引き出しの数は返さない＝「見られる権限の人にだけ」と画面に出る）
-- ・書き込みは一切しない（stable）。表の権限（RLS）も変えない。
create or replace function public.hq_cash_task_progress(p_task_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_link payroll_task_links%rowtype;
  v_total int; v_handed int; v_withdrawn int := 0; v_vis boolean := true;
  v_pending text[]; v_pending_n int; v_unres int := 0;
begin
  if auth.uid() is null or not exists (select 1 from users u where u.id = auth.uid() and u.is_active) then
    return jsonb_build_object('ok', false, 'reason', 'ログインが必要です');
  end if;
  if not coalesce(hq_task_visible(p_task_id), false) then
    return jsonb_build_object('ok', false, 'reason', 'このタスクは見られません');
  end if;
  select * into v_link from payroll_task_links where task_id = p_task_id and kind = 'cash' limit 1;
  if v_link.step_id is null then
    return jsonb_build_object('ok', true, 'is_cash', false);
  end if;

  with items as (
    select i.id, i.title, i.sort_order, (i.checked_at is not null) as handed,
           replace(replace(i.title, ' ', ''), chr(12288), '') as nm
      from hq_step_checklist_items i where i.step_id = v_link.step_id
  ),
  -- 名前で本人を探す（本部タスクのチェックを付ける処理 hq_check_payroll_task_item と同じ照合）
  -- 名前が1人に決まらない（見つからない／同じ名前が2人以上）項目は「確認できない人」として別に数える
  --（引き出しの「まだ」には入れない）
  matches as (
    select it.id as item_id, it.title, it.sort_order, it.handed, count(u.id) as n_users
      from items it
      left join users u on replace(replace(u.name, ' ', ''), chr(12288), '') = it.nm
     group by it.id, it.title, it.sort_order, it.handed
  ),
  pairs as (
    select m.item_id, m.title, m.sort_order, m.handed, m.n_users, u.id as user_id
      from matches m
      left join items it on it.id = m.item_id
      left join users u on m.n_users = 1 and replace(replace(u.name, ' ', ''), chr(12288), '') = it.nm
  ),
  rows_ as (
    select p.item_id, p.title, p.sort_order, p.handed, p.n_users, s.id as sig_id, s.user_id, s.year_month, s.contract_id, s.store_id,
           (s.withdrawn_at is not null) as withdrawn
      from pairs p
      left join sf_cash_handoff_signatures s
        on s.user_id = p.user_id and s.year_month = v_link.year_month
       and exists (select 1 from smaregi_contracts sc where sc.contract_id = s.contract_id and sc.corporation_id = v_link.corporation_id)
  ),
  per_item as (
    select item_id, min(title) as title, min(sort_order) as sort_order, bool_or(handed) as handed, max(n_users) <> 1 as unresolved, coalesce(bool_or(withdrawn), false) as withdrawn,
           -- 行があって、その行を今の人が見られないものが1つでもあれば false
           coalesce(bool_and(sig_id is null or (cash_handoff_can_write(store_id) and payroll_actor_sees_cash_row(user_id, year_month, contract_id))), true) as visible
      from rows_ group by item_id
  )
  select count(*), count(*) filter (where handed), count(*) filter (where withdrawn), coalesce(bool_and(visible), true), count(*) filter (where unresolved),
         array_agg(title order by sort_order) filter (where not handed and not withdrawn and not unresolved),
         count(*) filter (where not handed and not withdrawn and not unresolved)
    into v_total, v_handed, v_withdrawn, v_vis, v_unres, v_pending, v_pending_n
    from per_item;

  return jsonb_build_object(
    'ok', true, 'is_cash', true, 'year_month', v_link.year_month,
    'total', v_total, 'handed', v_handed, 'unresolved', v_unres,
    'withdraw_visible', v_vis,
    'withdrawn', case when v_vis then v_withdrawn else null end,
    'pending_both', case when v_vis then to_jsonb(coalesce(v_pending[1:10], '{}'::text[])) else '[]'::jsonb end,
    'pending_both_more', case when v_vis then greatest(coalesce(v_pending_n, 0) - 10, 0) else 0 end
  );
end
$fn$;

revoke all on function public.hq_cash_task_progress(uuid) from public, anon;
grant execute on function public.hq_cash_task_progress(uuid) to authenticated;
