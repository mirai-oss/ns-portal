-- 仕入れ移動（店舗間移動）の承認を 2 段階にする（第一承認 → 最終承認）  2026-12-01（担当F・社長依頼）
--   ・順番は必ず守る（第一承認の前に最終承認はできない）。申請者が第一承認者のときは最終承認だけ。却下はその段階の担当だけ。
--   ・PL への反映は最終承認のときだけ。判定は DB の関数の中（Slack・承認画面・経営ダッシュボードのどれから操作しても同じ）。
--   ・設定 app_settings.cost_transfer_approval が無ければ、動きは今までと同じ。経費の承認は変えない。
--   ・承認の関数 4 つは本番の定義を読み出して、必要な行だけ変えた。
--   戻し方: 2026-12-01c_cost_transfer_two_stage_rollback.sql
begin;

alter table public.cost_transfer_requests
  add column if not exists first_approver_id uuid,
  add column if not exists first_approved_by text,
  add column if not exists first_approved_at timestamptz;

-- 担当者の設定: app_settings.cost_transfer_approval = {"first": "<users.id>", "final": "<users.id>"}
-- （番号は非公開側の SQL で登録する。設定が無ければ、今までどおり社長・本部の 1 回の承認）
create or replace function public.ct_two_stage() returns jsonb
language sql stable security definer set search_path = public as $$
  select value from public.app_settings where key = 'cost_transfer_approval'
   and coalesce(value ->> 'first', '') ~ '^[0-9a-f-]{36}$' and coalesce(value ->> 'final', '') ~ '^[0-9a-f-]{36}$'
$$;
create or replace function public.ct_is_first_approver(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(p_user = (public.ct_two_stage() ->> 'first')::uuid
    and exists (select 1 from public.users where id = p_user and is_active), false)
$$;
-- いまの段階: single（2段階でない）/ first（第一承認待ち）/ final（最終承認待ち）
-- 申請者が第一承認者のとき、第一承認者が在職でないときは、最終承認だけ
create or replace function public.ct_stage(p_requester uuid, p_first_at timestamptz) returns text
language sql stable security definer set search_path = public as $$
  select case
    when c is null then 'single'
    when p_first_at is not null or p_requester is not distinct from (c ->> 'first')::uuid
      or not exists (select 1 from public.users where id = (c ->> 'first')::uuid and is_active) then 'final'
    else 'first' end
  from (select public.ct_two_stage() c) x
$$;
-- 操作する人がいまの段階の担当かどうか。サーバー（Slack）からは p_actor の先頭の番号、画面からはログインした本人
create or replace function public.ct_gate(p_request uuid, p_actor text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r record; c jsonb := public.ct_two_stage(); v_stage text; v_claims jsonb; v_id uuid; u record; v_need uuid; v_need_name text; v_pre text;
begin
  select requester_id, first_approved_at into r from public.cost_transfer_requests where id = p_request;
  if c is null or not found then return jsonb_build_object('stage', 'single'); end if;
  v_stage := public.ct_stage(r.requester_id, r.first_approved_at);
  begin v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb; exception when others then v_claims := null; end;
  if v_claims ->> 'role' = 'service_role' then
    v_pre := split_part(coalesce(p_actor, ''), ':', 1);
    if v_pre ~ '^[0-9a-f-]{36}$' then v_id := v_pre::uuid; end if;
  else
    v_id := auth.uid();
  end if;
  select id, name into u from public.users where id = v_id and is_active;
  v_need := (c ->> case when v_stage = 'first' then 'first' else 'final' end)::uuid;
  select name into v_need_name from public.users where id = v_need;
  return jsonb_build_object('stage', v_stage, 'ok', coalesce(u.id = v_need, false), 'actor_id', u.id, 'name', u.name,
    'waiting', v_need_name,
    'related', coalesce(u.id in ((c ->> 'first')::uuid, (c ->> 'final')::uuid), false),
    'error', case when v_stage = 'first' then '第一承認待ちです（第一承認は' || coalesce(v_need_name, '担当者') || 'さん）'
                  else '最終承認は' || coalesce(v_need_name, '担当者') || 'さんだけが行えます' end);
end $$;
-- 画面用: いまの段階と、自分が操作できるか
create or replace function public.cost_transfer_approval_state(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r record; g jsonb;
begin
  if not (public._is_request_admin() or public.ct_is_first_approver(auth.uid())) then raise exception 'forbidden'; end if;
  select first_approved_by, first_approved_at, status into r from public.cost_transfer_requests where id = p_id;
  if not found then return null; end if;
  g := public.ct_gate(p_id, null);
  return jsonb_build_object('stage', g ->> 'stage', 'status', r.status,
    'can_act', r.status = 'pending' and case when g ->> 'stage' = 'single' then public._is_request_admin() else coalesce((g ->> 'ok')::boolean, false) end,
    'waiting', g ->> 'waiting', 'first_by', r.first_approved_by, 'first_at', r.first_approved_at);
end $$;
-- 承認待ちの申請の中身が直されたら、第一承認はやり直し
create or replace function public.ct_reset_first_approval() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.status = 'pending' and new.status = 'pending' and old.first_approved_at is not null
     and (new.items, new.total, new.from_store, new.to_store, new.transfer_date, new.requester_id)
         is distinct from (old.items, old.total, old.from_store, old.to_store, old.transfer_date, old.requester_id) then
    new.first_approver_id := null; new.first_approved_by := null; new.first_approved_at := null;
  end if;
  return new;
end $$;
drop trigger if exists ct_reset_first_approval on public.cost_transfer_requests;
create trigger ct_reset_first_approval before update on public.cost_transfer_requests
  for each row execute function public.ct_reset_first_approval();
-- 親投稿のスレッドに、次の担当者あての一言を送る（親がまだ送れていなければ何もしない）
create or replace function public.approval_slack_thread(p_ref uuid, p_who text, p_text text) returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; v_ts text; v_sid text; v_user uuid;
begin
  begin
    select d.slack_ts into v_ts from public.approval_slack_posts p join public.notification_deliveries d on d.id = p.notification_id
     where p.kind = 'cost_transfer' and p.ref_id = p_ref;
    select value into v_secret from public.app_secrets where key = 'notify_slack_secret';
    if v_ts is null or coalesce(btrim(v_secret), '') = '' then return; end if;
    v_user := (public.ct_two_stage() ->> p_who)::uuid;
    select slack_user_id into v_sid from public.user_slack where user_id = v_user;
    perform net.http_post(
      url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', btrim(v_secret)),
      body := jsonb_build_object('action', 'send', 'notification_id', gen_random_uuid(), 'channel_key', 'hq.approval', 'thread_ts', v_ts,
        'text', case when v_sid ~ '^[UW][A-Z0-9]{6,}$' then '<@' || v_sid || '> ' else '' end || p_text,
        'event', 'approval_cost_transfer_thread', 'source', 'db:approval_slack', 'ref', jsonb_build_object('table', 'cost_transfer', 'id', p_ref)),
      timeout_milliseconds := 30000);
  exception when others then
    raise warning 'approval_slack_thread: %', sqlerrm;
  end;
end $$;

CREATE OR REPLACE FUNCTION public.cost_transfer_approve(p_request uuid, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; t record; g jsonb; it jsonb; v_amt numeric; v_ids text[] := '{}'; v_id text; v_nm text;
begin
  select * into t from public.cost_transfer_requests where id = p_request for update;
  g := public.ct_gate(p_request, p_actor);   -- 2026-12-01: 2段階承認（設定が無ければ stage='single' で今までどおり）
  if coalesce(g->>'stage', 'single') = 'single' and sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '承認は社長・本部のみ行えます'); end if;
  if t.id is null then return jsonb_build_object('ok', false, 'error', '対象の申請が見つかりません'); end if;
  if coalesce(g->>'stage', 'single') <> 'single' and not coalesce((g->>'related')::boolean, false) then
    return jsonb_build_object('ok', false, 'error', g->>'error'); end if;
  if t.status <> 'pending' then return jsonb_build_object('ok', false, 'error', '既に' || case when t.status = 'approved' then '承認' else '却下' end || '済みです'); end if;
  if coalesce(g->>'stage', 'single') <> 'single' then
    if not coalesce((g->>'ok')::boolean, false) then return jsonb_build_object('ok', false, 'error', g->>'error'); end if;
    if g->>'stage' = 'first' then
      update public.cost_transfer_requests set first_approver_id = (g->>'actor_id')::uuid, first_approved_by = g->>'name', first_approved_at = now() where id = p_request;
      return jsonb_build_object('ok', true, 'stage', 'first');
    end if;
    v_actor := (g->>'actor_id') || ':' || (g->>'name');
  end if;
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
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; g jsonb; n int;
begin
  perform 1 from public.cost_transfer_requests where id = p_request for update;
  g := public.ct_gate(p_request, p_actor);   -- 2026-12-01: 2段階承認。却下も、今の段階の担当者だけ
  if coalesce(g->>'stage', 'single') = 'single' then
    if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '却下は社長・本部のみ行えます'); end if;
  else
    if not coalesce((g->>'ok')::boolean, false) then return jsonb_build_object('ok', false, 'error', g->>'error'); end if;
    v_actor := (g->>'actor_id') || ':' || (g->>'name');
  end if;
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
  if not (public._is_request_admin() or public.ct_is_first_approver(auth.uid())) then raise exception 'forbidden'; end if;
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
  if sc->>'kind' = 'none' and not public.ct_is_first_approver(auth.uid()) then return jsonb_build_object('ok', false, 'error', '承認待ち一覧は社長・本部のみ閲覧できます'); end if;
  return jsonb_build_object('ok', true, 'rows', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'submittedAt', r.submitted_at, 'date', r.transfer_date, 'fromStore', r.from_store,
    'toStore', r.to_store, 'items', r.items, 'total', r.total, 'note', coalesce(r.note, ''), 'status', r.status, 'approver', coalesce(r.approver, ''), 'approvedAt', r.approved_at,
    'requesterName', coalesce(r.requester_name, ''), 'stage', public.ct_stage(r.requester_id, r.first_approved_at)) order by r.submitted_at desc) from public.cost_transfer_requests r where r.status = 'pending'), '[]'::jsonb));
end $function$;

create or replace function public.approval_slack_render(p_kind text, r jsonb, p_status text, p_nid uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c_portal constant text := 'https://mirai-oss.github.io/ns-portal/portal.html';
  v_test text := case when coalesce((r ->> 'test')::boolean, false) then '【テスト】' else '' end;
  v_icon text; v_state text; v_title text; v_body text := ''; v_summary text; v_done text; v_key text;
  v_value text; v_blocks jsonb; v_buttons jsonb; v_act text; v_n int := 0; v_total int := 0; it jsonb;
  v_name text; v_store text; v_cat text; v_who text; v_when timestamptz; v_photos boolean := false; v_amt text; v_url text;
  v_stage text := 'single'; v_cfg jsonb; v_who_next uuid; v_next_name text; v_next_slack text; v_first text; v_note text := '';
begin
  -- 2026-12-01: 仕入れ移動の2段階承認（テスト投稿は対象外）
  if p_kind = 'cost_transfer' and not coalesce((r ->> 'test')::boolean, false) then
    v_stage := public.ct_stage((r ->> 'requester_id')::uuid, (r ->> 'first_approved_at')::timestamptz);
    v_cfg := public.ct_two_stage();
    if nullif(r ->> 'first_approved_at', '') is not null then
      v_first := '第一承認：' || coalesce(nullif(public.approval_slack_esc(r ->> 'first_approved_by', 30), ''), '-')
        || '　' || to_char((r ->> 'first_approved_at')::timestamptz at time zone 'Asia/Tokyo', 'MM/DD HH24:MI');
    end if;
  end if;
  v_icon := case p_status when 'pending' then case when v_stage = 'final' then '🔵' else '🟡' end when 'approved' then '✅' when 'rejected' then '❌' else '⚪' end;
  v_state := case p_status when 'pending' then case v_stage when 'first' then '第一承認待ち' when 'final' then '最終承認待ち' else '承認待ち' end
    when 'approved' then '承認済み' when 'rejected' then '却下' else '取り消し' end;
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
        'text', jsonb_build_object('type', 'plain_text', 'text', case v_stage when 'first' then '第一承認' when 'final' then '最終承認' else '承認' end),
        'confirm', jsonb_build_object(
          'title', jsonb_build_object('type', 'plain_text', 'text', case v_stage when 'first' then '第一承認しますか？' when 'final' then '最終承認しますか？' else '承認しますか？' end),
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
    if v_stage <> 'single' then
      v_who_next := (v_cfg ->> case when v_stage = 'first' then 'first' else 'final' end)::uuid;
      select name into v_next_name from public.users where id = v_who_next;
      select slack_user_id into v_next_slack from public.user_slack where user_id = v_who_next;
      v_note := case when v_next_slack ~ '^[UW][A-Z0-9]{6,}$' then '<@' || v_next_slack || '>'
                     else coalesce(public.approval_slack_esc(v_next_name, 30), '担当者') end
        || ' さん、' || case when v_stage = 'first' then '第一承認' else '最終承認' end || 'をお願いします';
      if v_first is not null then v_note := v_first || E'\n' || v_note;
      elsif v_stage = 'final' then v_note := '申請者が第一承認者のため、最終承認のみです' || E'\n' || v_note; end if;
      v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'section', 'text', jsonb_build_object('type', 'mrkdwn', 'text', v_note)));
    end if;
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
    if v_first is not null and p_status <> 'cancelled' then v_done := v_first || E'\n' || v_done; end if;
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
    -- 2026-12-01: 2段階承認のときの担当の判定は cost_transfer_approve / _reject の中で行う
    if public.ct_two_stage() is null and not (coalesce(u.is_master, false) or u.role in ('CEO','HQ')) then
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
        -- 2026-12-01: 投稿の書き換えでは通知が鳴らないので、次の担当者へはスレッドで知らせる
        if new.status = 'pending' and old.first_approved_at is null and new.first_approved_at is not null then
          perform public.approval_slack_thread(new.id, 'final', '第一承認（' || public.approval_slack_esc(new.first_approved_by, 30) || '）がすみました。最終承認をお願いします。');
        elsif new.status = 'pending' and old.first_approved_at is not null and new.first_approved_at is null then
          perform public.approval_slack_thread(new.id, 'first', '内容が変わったため、第一承認からやり直しです。確認をお願いします。');
        end if;
      end if;
    elsif old.status = 'pending' then
      perform public.approval_slack_push('cost_transfer', to_jsonb(old), 'cancelled', false);
    end if;
  exception when others then raise warning 'approval_slack_cost_trg: %', sqlerrm;
  end;
  return null;
end $$;

do $$
declare f text;
begin
  foreach f in array array['ct_two_stage()', 'ct_is_first_approver(uuid)', 'ct_stage(uuid,timestamptz)', 'ct_gate(uuid,text)',
    'ct_reset_first_approval()', 'approval_slack_thread(uuid,text,text)', 'cost_transfer_approval_state(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
end $$;
grant execute on function public.cost_transfer_approval_state(uuid) to authenticated, service_role;
notify pgrst, 'reload schema';
commit;
