-- 2026-12-17 担当E: 試験（全部取り消す）。本番に何も残らない: 最後に必ず例外を投げて、ぜんぶ元に戻す。
-- やること: ①関数を仮に作る ②数が正しいか（別の数え方と突き合わせ）③権限（見られない人・ログインなし）
--           ④「全員の受け渡しが済む→工程と本部タスクが自動で完了」「取り消す→チェックが外れ、完了が元に戻る」
-- 外へは何も送らない: 通知の関数は、この中だけ「何もしない」に差し替える（最後の取り消しで元に戻る）。
create or replace function public.notify_lark(p_text text) returns void language sql as $$ select null::void $$;
create or replace function public.notify_route_send(p_kind text, p_target text, p_text text) returns void language sql as $$ select null::void $$;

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
  v_pending text[]; v_pending_n int;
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
    select i.id, i.title, (i.checked_at is not null) as handed,
           replace(replace(i.title, ' ', ''), chr(12288), '') as nm
      from hq_step_checklist_items i where i.step_id = v_link.step_id
  ),
  -- 名前で本人を探す（本部タスクのチェックを付ける処理 hq_check_payroll_task_item と同じ照合）
  pairs as (
    select it.id as item_id, it.handed, u.id as user_id
      from items it
      left join users u on replace(replace(u.name, ' ', ''), chr(12288), '') = it.nm
  ),
  rows_ as (
    select p.item_id, p.handed, s.id as sig_id, s.user_id, s.year_month, s.contract_id, s.store_id,
           (s.withdrawn_at is not null) as withdrawn
      from pairs p
      left join sf_cash_handoff_signatures s
        on s.user_id = p.user_id and s.year_month = v_link.year_month
       and exists (select 1 from smaregi_contracts sc where sc.contract_id = s.contract_id and sc.corporation_id = v_link.corporation_id)
  ),
  per_item as (
    select item_id, bool_or(handed) as handed, coalesce(bool_or(withdrawn), false) as withdrawn,
           -- 行があって、その行を今の人が見られないものが1つでもあれば false
           coalesce(bool_and(sig_id is null or (cash_handoff_can_write(store_id) and payroll_actor_sees_cash_row(user_id, year_month, contract_id))), true) as visible
      from rows_ group by item_id
  )
  select count(*), count(*) filter (where handed), count(*) filter (where withdrawn), coalesce(bool_and(visible), true)
    into v_total, v_handed, v_withdrawn, v_vis
    from per_item;

  if v_vis then
    select array_agg(x.title order by x.sort_order), count(*) into v_pending, v_pending_n
      from (select it.title, it.sort_order from hq_step_checklist_items it
             join per_item pi on pi.item_id = it.id
            where not pi.handed and not pi.withdrawn) x;
  end if;

  return jsonb_build_object(
    'ok', true, 'is_cash', true, 'year_month', v_link.year_month,
    'total', v_total, 'handed', v_handed,
    'withdraw_visible', v_vis,
    'withdrawn', case when v_vis then v_withdrawn else null end,
    'pending_both', case when v_vis then to_jsonb(coalesce(v_pending[1:10], '{}'::text[])) else '[]'::jsonb end,
    'pending_both_more', case when v_vis then greatest(coalesce(v_pending_n, 0) - 10, 0) else 0 end
  );
end
$fn$;

revoke all on function public.hq_cash_task_progress(uuid) from public, anon;
grant execute on function public.hq_cash_task_progress(uuid) to authenticated;


do $t$
declare
  v_out text := ''; v_master uuid; v_link record; v_r jsonb; v_chk int; v_w int; v_tid uuid; v_other uuid;
  v_ok boolean; v_status text; v_step_done timestamptz; v_n int; v_un record; v_c jsonb; v_task_status text;
begin
  select id into v_master from users where is_master and is_active order by created_at limit 1;
  -- 現金手渡しのタスクのうち、項目が5〜6件の最新（人が少なく確かめやすい）。なければ最新
  select l.* into v_link from payroll_task_links l
    where l.kind='cash' and (select count(*) from hq_step_checklist_items i where i.step_id=l.step_id) between 1 and 6
      and not exists (select 1 from hq_tasks t where t.id=l.task_id and t.status='done')
    order by l.year_month desc limit 1;
  if v_link.task_id is null then raise exception 'REHEARSAL_STOP: 試験に使えるタスクがありません'; end if;
  v_tid := v_link.task_id;
  v_out := v_out || format(E'対象: 年月=%s 項目=%s件\n', v_link.year_month, (select count(*) from hq_step_checklist_items where step_id=v_link.step_id));

  -- ログインなし
  perform set_config('request.jwt.claims', '{}', true); perform set_config('request.jwt.claim.sub','',true);
  execute 'set local role authenticated';
  v_r := hq_cash_task_progress(v_tid);
  v_out := v_out || format(E'T1 ログインなし → ok=%s（false が正）\n', v_r->>'ok');
  execute 'reset role';

  -- マスター
  perform set_config('request.jwt.claims', json_build_object('sub', v_master, 'role','authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  execute 'set local role authenticated';
  v_r := hq_cash_task_progress(v_tid);
  select count(*) filter (where checked_at is not null), count(*) into v_chk, v_n from hq_step_checklist_items where step_id=v_link.step_id;
  v_out := v_out || format(E'T2 マスター: total=%s(正:%s) handed=%s(正:%s) withdraw_visible=%s withdrawn=%s\n', v_r->>'total', v_n, v_r->>'handed', v_chk, v_r->>'withdraw_visible', v_r->>'withdrawn');
  -- 引き出しの別の数え方（名前で本人を探し、その月・その法人の契約の行の withdrawn_at）
  select count(*) into v_w from hq_step_checklist_items i
   where i.step_id=v_link.step_id and exists (
     select 1 from users u join sf_cash_handoff_signatures s on s.user_id=u.id
       join smaregi_contracts sc on sc.contract_id=s.contract_id
      where replace(replace(u.name,' ',''),chr(12288),'')=replace(replace(i.title,' ',''),chr(12288),'')
        and s.year_month=v_link.year_month and sc.corporation_id=v_link.corporation_id and s.withdrawn_at is not null);
  v_out := v_out || format(E'T3 引き出し: 関数=%s 別の数え方=%s（同じが正）\n', v_r->>'withdrawn', v_w);
  v_out := v_out || format(E'T3b 項目の返り値に金額・署名などの余計な項目が無い: keys=%s\n', (select string_agg(k, ',' order by k) from jsonb_object_keys(v_r) k));
  execute 'reset role';

  -- 見られない人（このタスクのメンバーでも担当でもない、有効な人。マスター・CEO・HQを除く）
  select u.id into v_other from users u
   where u.is_active and not u.is_master and u.role not in ('CEO','HQ')
     and not exists (select 1 from hq_task_members m where m.task_id=v_tid and m.user_id=u.id)
     and not exists (select 1 from hq_task_steps s where s.task_id=v_tid and (s.assignee_id=u.id or u.id = any(s.assignee_ids)))
   order by u.created_at limit 1;
  if v_other is not null then
    perform set_config('request.jwt.claims', json_build_object('sub', v_other, 'role','authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', v_other::text, true);
    execute 'set local role authenticated';
    v_r := hq_cash_task_progress(v_tid);
    v_out := v_out || format(E'T4 見られない人 → ok=%s（タスクが見える権限の人ならそのまま数が返る。見えないなら false）\n', v_r->>'ok');
    execute 'reset role';
  else v_out := v_out || E'T4 見られない人が見つからず省略\n'; end if;

  -- ④ 自動完了と取り消し（マスターで）
  perform set_config('request.jwt.claims', json_build_object('sub', v_master, 'role','authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  execute 'set local role authenticated';
  for v_un in select i.title from hq_step_checklist_items i where i.step_id=v_link.step_id and i.checked_at is null order by i.sort_order loop
    v_c := hq_check_payroll_task_item(v_link.year_month, 'cash', v_un.title, v_link.corporation_id);
    if not coalesce((v_c->>'ok')::boolean,false) then v_out := v_out || format(E'  チェックを付けられなかった: %s\n', v_c->>'reason'); end if;
  end loop;
  execute 'reset role';
  select completed_at into v_step_done from hq_task_steps where id=v_link.step_id;
  select status into v_task_status from hq_tasks where id=v_tid;
  v_out := v_out || format(E'T5 全員チェック後: 工程の完了=%s・タスクの状態=%s（工程に日時が入り done が正）\n', (v_step_done is not null), v_task_status);

  -- 取り消し: 受け渡しが済んでいる行を1つ選び、取消の関数を呼ぶ
  declare v_row sf_cash_handoff_signatures%rowtype; v_item_after timestamptz;
  begin
    select s.* into v_row from sf_cash_handoff_signatures s
      join smaregi_contracts sc on sc.contract_id=s.contract_id and sc.corporation_id=v_link.corporation_id
      join users u on u.id=s.user_id
     where s.year_month=v_link.year_month and s.completed_at is not null
       and exists (select 1 from hq_step_checklist_items i where i.step_id=v_link.step_id and replace(replace(i.title,' ',''),chr(12288),'')=replace(replace(u.name,' ',''),chr(12288),''))
     order by s.completed_at limit 1;
    if v_row.id is null then
      v_out := v_out || E'T6 取り消しの試験は省略（受け渡しが済んだ行が無い）\n';
    else
      perform set_config('request.jwt.claims', json_build_object('sub', v_master, 'role','authenticated')::text, true);
      perform set_config('request.jwt.claim.sub', v_master::text, true);
      execute 'set local role authenticated';
      perform cash_handoff_cancel__impl(v_row.user_id, v_row.year_month, v_row.contract_id, '試験（取り消す）', '{}'::jsonb, false);
      execute 'reset role';
      select i.checked_at into v_item_after from hq_step_checklist_items i join users u on replace(replace(i.title,' ',''),chr(12288),'')=replace(replace(u.name,' ',''),chr(12288),'')
        where i.step_id=v_link.step_id and u.id=v_row.user_id limit 1;
      select completed_at into v_step_done from hq_task_steps where id=v_link.step_id;
      select status into v_task_status from hq_tasks where id=v_tid;
      v_out := v_out || format(E'T6 取り消し後: その人のチェック=%s（外れて null が正）・工程の完了=%s（空が正）・タスクの状態=%s（done でなくなるのが正）\n', coalesce(v_item_after::text,'null'), coalesce(v_step_done::text,'空'), v_task_status);
    end if;
  end;

  raise exception E'REHEARSAL_OK（全部取り消し済み）\n%', v_out;
end
$t$;
