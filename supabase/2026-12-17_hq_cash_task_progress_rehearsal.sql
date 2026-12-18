-- 2026-12-17 担当E: 試験（全部取り消す）。本番に何も残らない: begin; で始め、最後に必ず例外を投げ、さらに rollback; で閉じる。
-- 流す前に: 通知の2つの関数（notify_lark / notify_route_send）の定義の指紋を控える（読み取り）。流した後に同じ指紋に戻っているか確かめる。
--   指紋の取り方（読み取り）: select proname, md5(pg_get_functiondef(oid)) from pg_proc where pronamespace='public'::regnamespace and proname in ('notify_lark','notify_route_send') order by 1;
--   流す前の指紋（12/17確認）: notify_lark=4134412209e931b9a02e5a37d33c967c / notify_route_send=0d9b3bb27f26a55f40c7ac753c2ae9d8
--   違っていたら、すぐ戻せる文 = 非公開の資料（NStyle-AI の orchestration/sql/cash_progress_restore_notify.sql）を流す。
-- やること: ①関数を仮に作る ②数が正しいか（別の数え方と突き合わせ・名前が決まらない人も） ③権限（ログインなし／タスクが見えない人／タスクは見えるが引き出しの行が見られない人）
--           ④「全員の受け渡しが済む→工程と本部タスクが自動で完了」「画面と同じ入口で取り消す→チェックが外れ、完了が元に戻る」
-- 外へは何も送らない: 通知の関数は、この中だけ「何もしない」に差し替える（rollback で元に戻る）。
begin;

create or replace function public.notify_lark(p_text text) returns void language sql as $$ select null::void $$;
create or replace function public.notify_route_send(p_kind text, p_target text, p_text text) returns void language sql as $$ select null::void $$;

-- 2026-12-17 担当E: 本部タスク「現金手渡し」の進み具合（引き出し x/n・受け渡し y/n）を返す読み取り専用の関数。
-- ・金額・署名・写真は返さない（人数と、まだの人の「名前」だけ。名前は本部タスクのチェックリストと同じもの）
-- ・見える範囲は今のままで広げない:
--     タスクが見えること（hq_task_visible）が前提。受け渡し(y)は本部タスクのチェックと同じ数なので、タスクが見える人には元から見えている。
--     引き出し(x)は、数える全員の行が「その人が今見られる行」（cash_handoff_can_write ＋ payroll_actor_sees_cash_row）のときだけ返す。
--     1人でも見られない行があれば withdraw_visible=false（引き出しの数は返さない＝「見られる権限の人にだけ」と画面に出る）
-- ・書き込みは一切しない（stable）。表の権限（RLS）も変えない。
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

do $t$
declare
  v_out text := ''; v_fail int := 0; v_master uuid; v_link record; v_r jsonb; v_chk int; v_w int; v_tid uuid;
  v_status text; v_step_done timestamptz; v_n int; v_un record; v_c jsonb; v_task_status text; v_unres int;
  v_u record; v_vis boolean; v_a_n int := 0; v_b_n int := 0; v_c_n int := 0; v_a_bad int := 0; v_b_bad int := 0; v_c_bad int := 0;
  v_expect_vis boolean; v_row sf_cash_handoff_signatures%rowtype; v_item_after timestamptz;
begin
  select id into v_master from users where is_master and is_active order by created_at limit 1;
  -- 現金手渡しのタスクのうち、項目が1〜6件で完了していない最新（人が少なく確かめやすい）
  select l.* into v_link from payroll_task_links l
    where l.kind='cash' and (select count(*) from hq_step_checklist_items i where i.step_id=l.step_id) between 1 and 6
      and not exists (select 1 from hq_tasks t where t.id=l.task_id and t.status='done')
    order by l.year_month desc limit 1;
  if v_link.task_id is null then raise exception 'REHEARSAL_STOP: 試験に使えるタスクがありません'; end if;
  v_tid := v_link.task_id;
  v_out := v_out || format(E'対象: 年月=%s 項目=%s件\n', v_link.year_month, (select count(*) from hq_step_checklist_items where step_id=v_link.step_id));

  -- T1 ログインなし
  perform set_config('request.jwt.claims', '{}', true); perform set_config('request.jwt.claim.sub','',true);
  execute 'set local role authenticated';
  v_r := hq_cash_task_progress(v_tid);
  execute 'reset role';
  if coalesce(v_r->>'ok','') = 'false' then v_out := v_out || E'T1 OK ログインなし → ok=false\n'; else v_fail := v_fail+1; v_out := v_out || format(E'T1 NG ログインなし → %s\n', v_r); end if;

  -- T2/T3 マスター
  perform set_config('request.jwt.claims', json_build_object('sub', v_master, 'role','authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  execute 'set local role authenticated';
  v_r := hq_cash_task_progress(v_tid);
  execute 'reset role';
  select count(*) filter (where checked_at is not null), count(*) into v_chk, v_n from hq_step_checklist_items where step_id=v_link.step_id;
  select count(*) into v_unres from hq_step_checklist_items i
   where i.step_id=v_link.step_id and (select count(*) from users u where replace(replace(u.name,' ',''),chr(12288),'')=replace(replace(i.title,' ',''),chr(12288),'')) <> 1;
  if (v_r->>'total')::int = v_n and (v_r->>'handed')::int = v_chk and (v_r->>'unresolved')::int = v_unres and (v_r->>'withdraw_visible')::boolean then
    v_out := v_out || format(E'T2 OK マスター: total=%s handed=%s 名前が決まらない人=%s（別の数え方と一致）\n', v_r->>'total', v_r->>'handed', v_r->>'unresolved');
  else v_fail := v_fail+1; v_out := v_out || format(E'T2 NG マスター: 関数=%s ／ 正: total=%s handed=%s unresolved=%s\n', v_r, v_n, v_chk, v_unres); end if;
  select count(*) into v_w from hq_step_checklist_items i
   where i.step_id=v_link.step_id and (select count(*) from users u where replace(replace(u.name,' ',''),chr(12288),'')=replace(replace(i.title,' ',''),chr(12288),'')) = 1
     and exists (
     select 1 from users u join sf_cash_handoff_signatures s on s.user_id=u.id
       join smaregi_contracts sc on sc.contract_id=s.contract_id
      where replace(replace(u.name,' ',''),chr(12288),'')=replace(replace(i.title,' ',''),chr(12288),'')
        and s.year_month=v_link.year_month and sc.corporation_id=v_link.corporation_id and s.withdrawn_at is not null);
  if (v_r->>'withdrawn')::int = v_w then v_out := v_out || format(E'T3 OK 引き出し: 関数=%s 別の数え方=%s\n', v_r->>'withdrawn', v_w);
  else v_fail := v_fail+1; v_out := v_out || format(E'T3 NG 引き出し: 関数=%s 別の数え方=%s\n', v_r->>'withdrawn', v_w); end if;
  if (select bool_and(k in ('ok','is_cash','year_month','total','handed','unresolved','withdraw_visible','withdrawn','pending_both','pending_both_more')) from jsonb_object_keys(v_r) k) then
    v_out := v_out || E'T3b OK 返り値に金額・署名などの余計な項目なし\n';
  else v_fail := v_fail+1; v_out := v_out || format(E'T3b NG 余計な項目: %s\n', (select string_agg(k, ',') from jsonb_object_keys(v_r) k)); end if;

  -- T4 全員の有効なユーザーで（マスターを除く）。a)タスクが見えない人 b)見えるが引き出しの行が見られない人 c)見えて引き出しも見える人
  for v_u in select id from users where is_active and not is_master order by created_at loop
    perform set_config('request.jwt.claims', json_build_object('sub', v_u.id, 'role','authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', v_u.id::text, true);
    execute 'set local role authenticated';
    v_vis := coalesce(hq_task_visible(v_tid), false);
    v_r := hq_cash_task_progress(v_tid);
    execute 'reset role';
    if not v_vis then
      v_a_n := v_a_n + 1;
      if coalesce(v_r->>'ok','') <> 'false' then v_a_bad := v_a_bad + 1; end if;
    else
      -- 関数とは別の書き方で、この人が数える全員の引き出しの行を見られるかを調べる（見られない行が1つでもあれば withdraw_visible=false が正）
      -- （行そのものは表の権限を通さず読み、人の権限は claims のまま関数で確かめる）
      select coalesce(bool_and(cash_handoff_can_write(s.store_id) and payroll_actor_sees_cash_row(s.user_id, s.year_month, s.contract_id)), true) into v_expect_vis
        from hq_step_checklist_items i
        join users u on replace(replace(u.name,' ',''),chr(12288),'')=replace(replace(i.title,' ',''),chr(12288),'')
        join sf_cash_handoff_signatures s on s.user_id=u.id and s.year_month=v_link.year_month
        join smaregi_contracts sc on sc.contract_id=s.contract_id and sc.corporation_id=v_link.corporation_id
       where i.step_id=v_link.step_id;
      if coalesce(v_r->>'ok','') <> 'true' then v_b_bad := v_b_bad + 1;
      elsif (v_r->>'withdraw_visible')::boolean <> v_expect_vis then v_b_bad := v_b_bad + 1;
      elsif not (v_r->>'withdraw_visible')::boolean and (v_r->'withdrawn' <> 'null'::jsonb or jsonb_array_length(v_r->'pending_both') <> 0) then v_b_bad := v_b_bad + 1;
      end if;
      if (v_r->>'withdraw_visible')::boolean then v_c_n := v_c_n + 1; else v_b_n := v_b_n + 1; end if;
    end if;
  end loop;
  v_fail := v_fail + (case when v_a_bad>0 or v_b_bad>0 then 1 else 0 end);
  v_out := v_out || format(E'T4a タスクが見えない人 %s人 → ok=false になっていない人 %s人（0が正。該当者0なら省略）\n', v_a_n, v_a_bad);
  v_out := v_out || format(E'T4b タスクは見えるが引き出しの行が見られない人 %s人／引き出しも見える人 %s人 → 食い違い %s人（0が正）。見られない人は引き出しの数も名前も返らないことを含めて確認\n', v_b_n, v_c_n, v_b_bad);

  -- T5 全員チェック（画面と同じ入口 hq_check_payroll_task_item）→ 工程とタスクが自動で完了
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
  if v_step_done is not null and v_task_status='done' then v_out := v_out || E'T5 OK 全員チェック後: 工程に完了の日時・タスクは done\n';
  else v_fail := v_fail+1; v_out := v_out || format(E'T5 NG 全員チェック後: 工程の完了=%s・タスクの状態=%s\n', v_step_done, v_task_status); end if;

  -- T6 取り消し（画面と同じ入口 cash_handoff_cancel）
  select s.* into v_row from sf_cash_handoff_signatures s
    join smaregi_contracts sc on sc.contract_id=s.contract_id and sc.corporation_id=v_link.corporation_id
    join users u on u.id=s.user_id
   where s.year_month=v_link.year_month and s.completed_at is not null
     and exists (select 1 from hq_step_checklist_items i where i.step_id=v_link.step_id and replace(replace(i.title,' ',''),chr(12288),'')=replace(replace(u.name,' ',''),chr(12288),''))
   order by s.completed_at limit 1;
  if v_row.id is null then
    v_out := v_out || E'T6 省略（受け渡しが済んだ行が無い）\n';
  else
    perform set_config('request.jwt.claims', json_build_object('sub', v_master, 'role','authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', v_master::text, true);
    execute 'set local role authenticated';
    v_c := cash_handoff_cancel(v_row.user_id, v_row.year_month, v_row.contract_id, '試験（取り消す）', '{}'::jsonb, false);
    execute 'reset role';
    select i.checked_at into v_item_after from hq_step_checklist_items i join users u on replace(replace(i.title,' ',''),chr(12288),'')=replace(replace(u.name,' ',''),chr(12288),'')
      where i.step_id=v_link.step_id and u.id=v_row.user_id limit 1;
    select completed_at into v_step_done from hq_task_steps where id=v_link.step_id;
    select status into v_task_status from hq_tasks where id=v_tid;
    if v_item_after is null and v_step_done is null and v_task_status <> 'done' then
      v_out := v_out || format(E'T6 OK 取り消し後: その人のチェックが外れ・工程の完了が空・タスクは %s\n', v_task_status);
    else v_fail := v_fail+1; v_out := v_out || format(E'T6 NG 取り消し後: チェック=%s 工程の完了=%s タスク=%s 返り値=%s\n', coalesce(v_item_after::text,'null'), coalesce(v_step_done::text,'空'), v_task_status, v_c); end if;
  end if;

  raise exception E'REHEARSAL_RESULT（全部取り消し済み） %\n%', case when v_fail=0 then 'ALL_PASS' else 'FAIL='||v_fail end, v_out;
end
$t$;

rollback;
