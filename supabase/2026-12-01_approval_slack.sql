-- 申請の承認を Slack で行う（店舗間の仕入れ移動・従業員経費）  2026-12-01（担当F・社長依頼）
--   ・通知先: 店舗間移動 = slack_channels の 'hq.approval'／経費 = 承認者の個人 DM（'user:<users.id>'）
--   ・適用しただけでは何も送らない（app_settings.approval_slack が両方 false）。開始は別に承認を得て true にする。
--   ・画面と Slack のどちらで処理しても、同じ投稿の状態が書き換わる（トリガー）。
--   ・承認・却下の本体は今ある関数（cost_transfer_approve / _reject、expense_approve / _reject）をそのまま使う。
--   ・あわせて経費の 3 関数からログイン無し（anon）の実行権限を外す。
--   戻し方: 2026-12-01_approval_slack_rollback.sql
begin;

insert into public.app_settings(key, value) values ('approval_slack', '{"cost_transfer": false, "expense": false}'::jsonb)
on conflict (key) do nothing;

-- 申請 1 件につき Slack の親投稿 1 件（notification_deliveries の id を覚えておく）
create table if not exists public.approval_slack_posts (
  kind text not null check (kind in ('cost_transfer','expense')),
  ref_id uuid not null,
  notification_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (kind, ref_id)
);
-- テスト用の申請（本物の申請・PL・本部タスクには一切触れない）
create table if not exists public.approval_slack_tests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('cost_transfer','expense')),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  approver_id uuid not null,
  decided_by uuid,
  decided_at timestamptz,
  reject_reason text,
  created_at timestamptz not null default now()
);
alter table public.approval_slack_posts enable row level security;
alter table public.approval_slack_tests enable row level security;
revoke all on public.approval_slack_posts, public.approval_slack_tests from public, anon, authenticated;

create or replace function public.approval_slack_on(p_kind text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select value -> p_kind = 'true'::jsonb from public.app_settings where key = 'approval_slack'), false)
$$;

-- Slack の書式に使う文字を無害にし、改行を詰めて長さを切る
create or replace function public.approval_slack_esc(p text, p_max int) returns text
language sql immutable as $$
  select replace(replace(replace(
    case when length(s) > p_max then left(s, p_max) || '…' else s end, '&', '&amp;'), '<', '&lt;'), '>', '&gt;')
  from (select btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')) s) x
$$;
create or replace function public.approval_slack_yen(p numeric) returns text
language sql immutable as $$ select '¥' || to_char(round(coalesce(p, 0)), 'FM999,999,999,990') $$;

-- 親投稿の本文（状態が分かる 1 行目＋要点）とボタン
create or replace function public.approval_slack_render(p_kind text, r jsonb, p_status text, p_nid uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c_portal constant text := 'https://mirai-oss.github.io/ns-portal/portal.html';
  v_test text := case when coalesce((r ->> 'test')::boolean, false) then '【テスト】' else '' end;
  v_icon text; v_state text; v_title text; v_body text := ''; v_summary text; v_done text; v_key text;
  v_value text; v_blocks jsonb; v_buttons jsonb; v_act text; v_n int := 0; v_total int := 0; it jsonb;
  v_name text; v_store text; v_cat text; v_who text; v_when timestamptz; v_photos boolean := false; v_amt text;
begin
  v_icon := case p_status when 'pending' then '🟡' when 'approved' then '✅' when 'rejected' then '❌' else '⚪' end;
  v_state := case p_status when 'pending' then '承認待ち' when 'approved' then '承認済み' when 'rejected' then '却下' else '取り消し' end;
  v_value := jsonb_build_object('id', r ->> 'id', 'notification_id', p_nid)::text;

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
    if p_kind = 'cost_transfer' then
      v_buttons := v_buttons || jsonb_build_array(jsonb_build_object('type', 'button', 'action_id', 'approval.open', 'value', v_value,
        'url', c_portal || '?open=keiei-pl', 'text', jsonb_build_object('type', 'plain_text', 'text', '詳細確認')));
    elsif v_photos then
      v_buttons := v_buttons || jsonb_build_array(jsonb_build_object('type', 'button', 'action_id', 'approval.expense.receipt', 'value', v_value,
        'text', jsonb_build_object('type', 'plain_text', 'text', '領収書確認')));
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
    v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'context', 'elements',
      jsonb_build_array(jsonb_build_object('type', 'mrkdwn', 'text', v_done))));
  end if;

  return jsonb_build_object('channel_key', v_key,
    'text', v_icon || ' ' || v_test || v_state || '｜' || v_title || '　' || v_summary,
    'blocks', v_blocks);
end $$;

-- Slack へ送る（p_new）／送った投稿を書き換える。失敗しても申請や承認は止めない
create or replace function public.approval_slack_push(p_kind text, r jsonb, p_status text, p_new boolean) returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; v_nid uuid; m jsonb; v_ref uuid := (r ->> 'id')::uuid;
begin
  begin
    select value into v_secret from public.app_secrets where key = 'notify_slack_secret';
    if coalesce(btrim(v_secret), '') = '' then raise warning 'approval_slack_push: notify_slack_secret 未設定'; return; end if;
    if p_new then
      v_nid := gen_random_uuid();
      insert into public.approval_slack_posts(kind, ref_id, notification_id) values (p_kind, v_ref, v_nid)
      on conflict (kind, ref_id) do update set notification_id = excluded.notification_id, created_at = now();
    else
      select notification_id into v_nid from public.approval_slack_posts where kind = p_kind and ref_id = v_ref;
      if v_nid is null then return; end if;
    end if;
    m := public.approval_slack_render(p_kind, r, p_status, v_nid);
    perform net.http_post(
      url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', btrim(v_secret)),
      body := jsonb_build_object('action', case when p_new then 'send' else 'update' end, 'notification_id', v_nid,
        'channel_key', m ->> 'channel_key', 'text', m ->> 'text', 'blocks', m -> 'blocks',
        'event', 'approval_' || p_kind, 'source', 'db:approval_slack', 'ref', jsonb_build_object('table', p_kind, 'id', v_ref)),
      timeout_milliseconds := 30000);
  exception when others then
    raise warning 'approval_slack_push: %', sqlerrm;
  end;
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

create or replace function public.approval_slack_expense_trg() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    if tg_op = 'DELETE' then
      if old.status = 'pending' then perform public.approval_slack_push('expense', to_jsonb(old), 'cancelled', false); end if;
      return null;
    end if;
    if new.status = 'pending' and (tg_op = 'INSERT' or old.status is distinct from 'pending') then
      if new.approver_id is not null and public.approval_slack_on('expense') then
        perform public.approval_slack_push('expense', to_jsonb(new), 'pending', true);
      end if;
    elsif tg_op = 'UPDATE' and to_jsonb(new) is distinct from to_jsonb(old) then
      perform public.approval_slack_push('expense', to_jsonb(new),
        case when new.status in ('pending','approved','rejected') then new.status else 'cancelled' end, false);
      -- 申請した人へ結果を DM（Slack 連携済みの人だけ）
      if old.status = 'pending' and new.status in ('approved','rejected') and public.approval_slack_on('expense')
         and exists (select 1 from public.user_slack where user_id = new.applicant_id) then
        perform public.notify_route_send('slack', 'user:' || new.applicant_id,
          case when new.status = 'approved' then '✅ 経費申請が承認されました' else '❌ 経費申請が差し戻されました' end
          || E'\n' || public.approval_slack_yen(new.amount) || '　' || public.approval_slack_esc(new.purpose, 200)
          || case when new.status = 'rejected' then E'\n理由：' || public.approval_slack_esc(new.reject_reason, 200) else '' end);
      end if;
    end if;
  exception when others then raise warning 'approval_slack_expense_trg: %', sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists approval_slack_cost on public.cost_transfer_requests;
create trigger approval_slack_cost after insert or update or delete on public.cost_transfer_requests
  for each row execute function public.approval_slack_cost_trg();
drop trigger if exists approval_slack_expense on public.expense_requests;
create trigger approval_slack_expense after insert or update or delete on public.expense_requests
  for each row execute function public.approval_slack_expense_trg();

-- Slack のボタンから呼ぶ唯一の入口（EF slack-interact。service_role のみ）。権限はここで判定する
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

create or replace function public.approval_slack_receipts(p_id uuid, p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u record; v_approver uuid;
begin
  select id, is_master, is_active into u from public.users where id = p_actor;
  if not found or not u.is_active then return jsonb_build_object('ok', false, 'message', 'あなたは操作できません'); end if;
  select approver_id into v_approver from public.expense_requests where id = p_id;
  if not found then
    select approver_id into v_approver from public.approval_slack_tests where id = p_id and kind = 'expense';
    if not found then return jsonb_build_object('ok', false, 'message', '対象の申請が見つかりません'); end if;
  end if;
  if not (v_approver = u.id or coalesce(u.is_master, false)) then
    return jsonb_build_object('ok', false, 'message', 'この申請の承認者ではありません');
  end if;
  return jsonb_build_object('ok', true, 'paths', coalesce((select jsonb_agg(storage_path order by created_at) from public.expense_photos where request_id = p_id), '[]'::jsonb));
end $$;

create or replace function public.approval_slack_test_row(p_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('test', true, 'id', t.id, 'status', t.status, 'approver_id', t.approver_id, 'applicant_id', t.approver_id,
    'decided_by', t.decided_by, 'decided_at', t.decided_at, 'approved_at', t.decided_at, 'reject_reason', t.reject_reason,
    'approver', (select name from public.users where id = t.decided_by),
    'from_store', 'テスト店舗A', 'to_store', 'テスト店舗B', 'transfer_date', (t.created_at at time zone 'Asia/Tokyo')::date,
    'requester_name', 'テスト 太郎', 'total', 1000, 'items', '[{"name":"テスト品目","qty":1,"unitPrice":1000}]'::jsonb,
    'amount', 1000, 'purpose', 'テスト（備品購入）', 'use_date', (t.created_at at time zone 'Asia/Tokyo')::date)
  from public.approval_slack_tests t where t.id = p_id
$$;

-- テストの投稿を 1 件出す（管理者が SQL で実行する。画面や anon からは呼べない）
create or replace function public.approval_slack_send_test(p_kind text, p_approver uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  insert into public.approval_slack_tests(kind, approver_id) values (p_kind, p_approver) returning id into v_id;
  perform public.approval_slack_push(p_kind, public.approval_slack_test_row(v_id), 'pending', true);
  return v_id;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'approval_slack_on(text)', 'approval_slack_esc(text,int)', 'approval_slack_yen(numeric)', 'approval_slack_render(text,jsonb,text,uuid)',
    'approval_slack_push(text,jsonb,text,boolean)', 'approval_slack_cost_trg()', 'approval_slack_expense_trg()',
    'approval_slack_decide(text,uuid,uuid,text,text)', 'approval_slack_receipts(uuid,uuid)', 'approval_slack_test_row(uuid)', 'approval_slack_send_test(text,uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
end $$;
grant execute on function public.approval_slack_decide(text,uuid,uuid,text,text) to service_role;
grant execute on function public.approval_slack_receipts(uuid,uuid) to service_role;

-- 経費の関数は、ログインした人だけが呼べるようにする
revoke execute on function public.expense_submit(uuid), public.expense_approve(uuid,text), public.expense_reject(uuid,text) from public, anon;
grant execute on function public.expense_submit(uuid), public.expense_approve(uuid,text), public.expense_reject(uuid,text) to authenticated, service_role;

notify pgrst, 'reload schema';
commit;
