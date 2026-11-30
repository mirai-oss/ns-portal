-- 2026-12-01c の戻し。まず 1 回の承認に戻すだけなら、次の 1 行でよい（仕組みは残る）
--   delete from public.app_settings where key = 'cost_transfer_approval';
-- 以下は関数を元の定義に戻して、追加した部品を外す（申請の表に足した 3 つの列は、記録なので残す）
begin;
delete from public.app_settings where key = 'cost_transfer_approval';
CREATE OR REPLACE FUNCTION public.cost_transfer_approve(p_request uuid, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; t record; it jsonb; v_amt numeric; v_ids text[] := '{}'; v_id text; v_nm text;
begin
  if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '承認は社長・本部のみ行えます'); end if;
  select * into t from public.cost_transfer_requests where id = p_request for update;
  if not found then return jsonb_build_object('ok', false, 'error', '対象の申請が見つかりません'); end if;
  if t.status <> 'pending' then return jsonb_build_object('ok', false, 'error', '既に' || case when t.status = 'approved' then '承認' else '却下' end || '済みです'); end if;
  begin
    for it in select value from jsonb_array_elements(coalesce(t.items, '[]'::jsonb)) loop
      v_nm := btrim(coalesce(it->>'name', ''));
      v_amt := coalesce(round(nullif(it->>'unitPrice', '')::numeric * nullif(it->>'qty', '')::numeric), nullif(it->>'amount', '')::numeric, 0);
      if v_nm = '' or v_amt <= 0 then continue; end if;
      v_id := public._ct_write(t.transfer_date, t.from_store, t.to_store, v_nm, v_amt, v_actor); v_ids := v_ids || v_id;
    end loop;
    if coalesce(array_length(v_ids, 1), 0) = 0 then raise exception 'PLへ書き込める明細がありませんでした'; end if;
  exception when others then
    return jsonb_build_object('ok', false, 'error', sqlerrm);
  end;
  update public.cost_transfer_requests set status = 'approved', approver = regexp_replace(v_actor, '^[0-9a-f-]{36}:', ''), approved_at = now() where id = p_request;
  return jsonb_build_object('ok', true, 'writtenIds', to_jsonb(v_ids));
end $function$;

CREATE OR REPLACE FUNCTION public.cost_transfer_reject(p_request uuid, p_reason text DEFAULT ''::text, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; n int;
begin
  if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '却下は社長・本部のみ行えます'); end if;
  update public.cost_transfer_requests set status = 'rejected', reject_reason = left(coalesce(p_reason, ''), 200),
    approver = regexp_replace(v_actor, '^[0-9a-f-]{36}:', ''), approved_at = now() where id = p_request and status = 'pending';
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('ok', false, 'error', '対象の申請が見つからないか、既に処理済みです'); end if;
  return jsonb_build_object('ok', true);
end $function$;

CREATE OR REPLACE FUNCTION public.cost_transfer_request_get(p_id uuid)
 RETURNS TABLE(id uuid, transfer_date date, from_store text, to_store text, items jsonb, total numeric, note text, requester_id uuid, requester_name text, status text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public._is_request_admin() then raise exception 'forbidden'; end if;
  return query select r.id, r.transfer_date::date, r.from_store, r.to_store, r.items, r.total::numeric, r.note, r.requester_id, r.requester_name, r.status::text
               from public.cost_transfer_requests r where r.id = p_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.cost_transfer_pending_list()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(null);
begin
  if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '承認待ち一覧は社長・本部のみ閲覧できます'); end if;
  return jsonb_build_object('ok', true, 'rows', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'submittedAt', r.submitted_at, 'date', r.transfer_date, 'fromStore', r.from_store,
    'toStore', r.to_store, 'items', r.items, 'total', r.total, 'note', coalesce(r.note, ''), 'status', r.status, 'approver', coalesce(r.approver, ''), 'approvedAt', r.approved_at,
    'requesterName', coalesce(r.requester_name, '')) order by r.submitted_at desc) from public.cost_transfer_requests r where r.status = 'pending'), '[]'::jsonb));
end $function$;

create or replace function public.approval_slack_render(p_kind text, r jsonb, p_status text, p_nid uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c_portal constant text := 'https://mirai-oss.github.io/ns-portal/portal.html';
  v_test text := case when coalesce((r ->> 'test')::boolean, false) then '【テスト】' else '' end;
  v_icon text; v_state text; v_title text; v_body text := ''; v_summary text; v_done text; v_key text;
  v_value text; v_blocks jsonb; v_buttons jsonb; v_act text; v_n int := 0; v_total int := 0; it jsonb;
  v_name text; v_store text; v_cat text; v_who text; v_when timestamptz; v_photos boolean := false; v_amt text; v_url text;
begin
  v_icon := case p_status when 'pending' then '🟡' when 'approved' then '✅' when 'rejected' then '❌' else '⚪' end;
  v_state := case p_status when 'pending' then '承認待ち' when 'approved' then '承認済み' when 'rejected' then '却下' else '取り消し' end;
  v_value := jsonb_build_object('id', r ->> 'id', 'notification_id', p_nid)::text;
  -- その申請 1 件を管理システムで直接開く（そこから承認もできる）
  v_url := c_portal || '?open=' || case when p_kind = 'cost_transfer' then 'keiei-transfer' else 'expenses' end || '&id=' || (r ->> 'id');

  if p_kind = 'cost_transfer' then
    v_act := 'approval.cost';
    v_key := 'hq.approval';
    v_title := '店舗間移動';
    v_amt := public.approval_slack_yen((r ->> 'total')::numeric);
    v_summary := public.approval_slack_esc(r ->> 'from_store', 30) || ' → ' || public.approval_slack_esc(r ->> 'to_store', 30) || '　' || v_amt;
    v_body := '*' || public.approval_slack_esc(r ->> 'from_store', 30) || ' → ' || public.approval_slack_esc(r ->> 'to_store', 30) || '*　*' || v_amt || '*'
      || E'\n移動日 ' || coalesce(to_char((r ->> 'transfer_date')::date, 'MM/DD'), '-')
      || '　申請 ' || coalesce(nullif(public.approval_slack_esc(r ->> 'requester_name', 30), ''), '-');
    v_total := jsonb_array_length(case when jsonb_typeof(r -> 'items') = 'array' then r -> 'items' else '[]'::jsonb end);
    for it in select value from jsonb_array_elements(case when jsonb_typeof(r -> 'items') = 'array' then r -> 'items' else '[]'::jsonb end) loop
      v_n := v_n + 1;
      exit when v_n > 10;
      v_body := v_body || E'\n• ' || public.approval_slack_esc(it ->> 'name', 40)
        || coalesce(' × ' || nullif(public.approval_slack_esc(it ->> 'qty', 10), ''), '') || '　'
        || public.approval_slack_yen(coalesce(
             case when (it ->> 'unitPrice') ~ '^-?\d+(\.\d+)?$' and (it ->> 'qty') ~ '^-?\d+(\.\d+)?$' then (it ->> 'unitPrice')::numeric * (it ->> 'qty')::numeric end,
             case when (it ->> 'amount') ~ '^-?\d+(\.\d+)?$' then (it ->> 'amount')::numeric end, 0));
    end loop;
    if v_total > 10 then v_body := v_body || E'\nほか ' || (v_total - 10) || ' 品目'; end if;
    if coalesce(btrim(r ->> 'note'), '') <> '' then v_body := v_body || E'\nメモ：' || public.approval_slack_esc(r ->> 'note', 200); end if;
    v_who := r ->> 'approver';
    v_when := (r ->> 'approved_at')::timestamptz;
  else
    v_act := 'approval.expense';
    v_key := 'user:' || (r ->> 'approver_id');
    v_title := '経費申請';
    v_amt := public.approval_slack_yen((r ->> 'amount')::numeric);
    select name into v_name from public.users where id = (r ->> 'applicant_id')::uuid;
    select name into v_store from public.stores where id = (r ->> 'store_id')::uuid;
    select name into v_cat from public.expense_categories where id = (r ->> 'category_id')::uuid;
    if coalesce((r ->> 'test')::boolean, false) then v_name := 'テスト 太郎'; v_store := 'テスト店舗'; end if;
    v_summary := coalesce(public.approval_slack_esc(v_name, 30), '-') || '　' || v_amt;
    v_body := '*' || v_amt || '*　' || public.approval_slack_esc(r ->> 'purpose', 200)
      || E'\n申請者 ' || coalesce(public.approval_slack_esc(v_name, 30), '-') || coalesce('（' || public.approval_slack_esc(v_store, 30) || '）', '')
      || E'\n利用日 ' || coalesce(to_char((r ->> 'use_date')::date, 'MM/DD'), '-') || coalesce('　区分 ' || public.approval_slack_esc(v_cat, 30), '');
    if coalesce(btrim(r ->> 'memo'), '') <> '' then v_body := v_body || E'\nメモ：' || public.approval_slack_esc(r ->> 'memo', 200); end if;
    v_photos := exists (select 1 from public.expense_photos where request_id = (r ->> 'id')::uuid);
    if coalesce((r ->> 'test')::boolean, false) then
      select name into v_who from public.users where id = (r ->> 'decided_by')::uuid;
    else
      select u.name into v_who from public.expense_approvals a join public.users u on u.id = a.approver_id
       where a.request_id = (r ->> 'id')::uuid order by a.acted_at desc limit 1;
    end if;
    v_when := (r ->> 'decided_at')::timestamptz;
  end if;

  v_blocks := jsonb_build_array(jsonb_build_object('type', 'section', 'text', jsonb_build_object('type', 'mrkdwn',
    'text', left(v_icon || ' *' || v_test || v_state || '｜' || v_title || E'*\n' || v_body, 2900))));

  if p_status = 'pending' then
    v_buttons := jsonb_build_array(
      jsonb_build_object('type', 'button', 'style', 'primary', 'action_id', v_act || '.approve', 'value', v_value,
        'text', jsonb_build_object('type', 'plain_text', 'text', '承認'),
        'confirm', jsonb_build_object(
          'title', jsonb_build_object('type', 'plain_text', 'text', '承認しますか？'),
          'text', jsonb_build_object('type', 'mrkdwn', 'text', left(v_test || v_title || E'\n' || v_summary, 290)),
          'confirm', jsonb_build_object('type', 'plain_text', 'text', '承認する'),
          'deny', jsonb_build_object('type', 'plain_text', 'text', 'やめる'))),
      jsonb_build_object('type', 'button', 'style', 'danger', 'action_id', v_act || '.reject', 'value', v_value,
        'text', jsonb_build_object('type', 'plain_text', 'text', '却下')));
    if p_kind = 'expense' and v_photos then
      v_buttons := v_buttons || jsonb_build_array(jsonb_build_object('type', 'button', 'action_id', 'approval.expense.receipt', 'value', v_value,
        'text', jsonb_build_object('type', 'plain_text', 'text', '領収書確認')));
    end if;
    v_buttons := v_buttons || jsonb_build_array(jsonb_build_object('type', 'button', 'action_id', 'approval.open', 'value', v_value,
      'url', v_url, 'text', jsonb_build_object('type', 'plain_text', 'text', '詳細確認')));
    v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'actions', 'elements', v_buttons));
    if p_kind = 'expense' and not v_photos then
      v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'context', 'elements',
        jsonb_build_array(jsonb_build_object('type', 'mrkdwn', 'text', '領収書の添付はありません'))));
    end if;
  else
    v_done := case p_status when 'approved' then '承認' when 'rejected' then '却下' else '申請が取り消されました' end;
    if p_status in ('approved','rejected') then
      v_done := v_done || '：' || coalesce(nullif(public.approval_slack_esc(v_who, 30), ''), '-')
        || coalesce('　' || to_char(v_when at time zone 'Asia/Tokyo', 'MM/DD HH24:MI'), '');
    end if;
    if p_status = 'rejected' and coalesce(btrim(r ->> 'reject_reason'), '') <> '' then
      v_done := v_done || E'\n理由：' || public.approval_slack_esc(r ->> 'reject_reason', 200);
    end if;
    if p_status <> 'cancelled' then v_done := v_done || E'\n<' || v_url || '|詳細を開く>'; end if;
    v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'context', 'elements',
      jsonb_build_array(jsonb_build_object('type', 'mrkdwn', 'text', v_done))));
  end if;

  return jsonb_build_object('channel_key', v_key,
    'text', v_icon || ' ' || v_test || v_state || '｜' || v_title || '　' || v_summary,
    'blocks', v_blocks);
end $$;

create or replace function public.approval_slack_decide(p_kind text, p_id uuid, p_actor uuid, p_action text, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  u record; t public.approval_slack_tests; e record; res jsonb; x record;
  v_reason text := left(btrim(coalesce(p_reason, '')), 200);
  v_claims text; v_sub text;
begin
  if p_kind not in ('cost_transfer','expense') or p_action not in ('approve','reject') then
    return jsonb_build_object('ok', false, 'message', '対応していない操作です');
  end if;
  select id, name, role, is_master, is_active into u from public.users where id = p_actor;
  if not found or not u.is_active then return jsonb_build_object('ok', false, 'message', 'あなたは操作できません'); end if;
  if p_action = 'reject' and v_reason = '' then return jsonb_build_object('ok', false, 'message', '理由を入力してください'); end if;

  select * into t from public.approval_slack_tests where id = p_id and kind = p_kind for update;
  if found then
    if p_kind = 'cost_transfer' and not (coalesce(u.is_master, false) or u.role in ('CEO','HQ')) then
      return jsonb_build_object('ok', false, 'message', '承認は社長・本部のみ行えます');
    elsif p_kind = 'expense' and not (t.approver_id = u.id or coalesce(u.is_master, false)) then
      return jsonb_build_object('ok', false, 'message', 'この申請の承認者ではありません');
    end if;
    if t.status <> 'pending' then return jsonb_build_object('ok', false, 'message', '既に処理済みです'); end if;
    update public.approval_slack_tests set status = case when p_action = 'approve' then 'approved' else 'rejected' end,
      decided_by = u.id, decided_at = now(), reject_reason = nullif(v_reason, '') where id = t.id returning * into t;
    perform public.approval_slack_push(p_kind, public.approval_slack_test_row(t.id), t.status, false);
    return jsonb_build_object('ok', true, 'test', true);
  end if;

  if p_kind = 'cost_transfer' then
    if not (coalesce(u.is_master, false) or u.role in ('CEO','HQ')) then
      return jsonb_build_object('ok', false, 'message', '承認は社長・本部のみ行えます');
    end if;
    if p_action = 'approve' then
      res := public.cost_transfer_approve(p_id, u.id::text || ':' || coalesce(u.name, ''));
    else
      res := public.cost_transfer_reject(p_id, v_reason, u.id::text || ':' || coalesce(u.name, ''));
    end if;
    return jsonb_build_object('ok', coalesce((res ->> 'ok')::boolean, false), 'message', res ->> 'error');
  end if;

  select * into e from public.expense_requests where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'message', '対象の申請が見つかりません'); end if;
  if not (e.approver_id = u.id or coalesce(u.is_master, false)) then
    return jsonb_build_object('ok', false, 'message', 'この申請の承認者ではありません');
  end if;
  if e.status <> 'pending' then return jsonb_build_object('ok', false, 'message', '既に処理済みです'); end if;
  -- 画面と同じ関数を「押した本人」として実行する（この処理の中だけ）
  v_claims := current_setting('request.jwt.claims', true);
  v_sub := current_setting('request.jwt.claim.sub', true);
  begin
    perform set_config('request.jwt.claim.sub', u.id::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', u.id, 'role', 'authenticated')::text, true);
    if p_action = 'approve' then
      for x in select * from public.expense_approve(p_id, 'Slackで承認') loop
        if x.channel_kind = 'chatwork' then perform public.notify_route_send('chatwork', x.target, x.title || E'\n' || x.body); end if;
      end loop;
    else
      for x in select * from public.expense_reject(p_id, v_reason) loop
        if x.channel_kind = 'chatwork' then perform public.notify_route_send('chatwork', x.target, x.title || E'\n' || x.body); end if;
      end loop;
    end if;
    perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
    perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  exception when others then
    return jsonb_build_object('ok', false, 'message', sqlerrm);
  end;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.approval_slack_cost_trg() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    if tg_op = 'INSERT' then
      if new.status = 'pending' and public.approval_slack_on('cost_transfer') then
        perform public.approval_slack_push('cost_transfer', to_jsonb(new), 'pending', true);
      end if;
    elsif tg_op = 'UPDATE' then
      if to_jsonb(new) is distinct from to_jsonb(old) then
        perform public.approval_slack_push('cost_transfer', to_jsonb(new),
          case when new.status in ('pending','approved','rejected') then new.status else 'cancelled' end, false);
      end if;
    elsif old.status = 'pending' then
      perform public.approval_slack_push('cost_transfer', to_jsonb(old), 'cancelled', false);
    end if;
  exception when others then raise warning 'approval_slack_cost_trg: %', sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists ct_reset_first_approval on public.cost_transfer_requests;
drop function if exists public.ct_reset_first_approval();
drop function if exists public.cost_transfer_approval_state(uuid);
drop function if exists public.approval_slack_thread(uuid,text,text);
drop function if exists public.ct_gate(uuid,text);
drop function if exists public.ct_stage(uuid,timestamptz);
drop function if exists public.ct_is_first_approver(uuid);
drop function if exists public.ct_two_stage();
notify pgrst, 'reload schema';
commit;
