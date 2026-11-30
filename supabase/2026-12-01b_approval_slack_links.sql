-- 申請の Slack 承認: 「詳細確認」を、その申請 1 件の画面（そこから承認できる）へのリンクにする  2026-12-01（担当F・社長依頼）
--   2026-12-01_approval_slack.sql の approval_slack_render だけを置き換える（引数・権限は変わらない）。
--   先に画面（portal.html・expenses.html・transfer-approval.html）を公開してから適用する。
--   戻し方: 2026-12-01b_approval_slack_links_rollback.sql
begin;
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
notify pgrst, 'reload schema';
commit;
