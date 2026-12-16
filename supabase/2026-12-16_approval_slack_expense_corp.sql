-- 2026-12-16 担当F（24番F②の続き・別の1本）: Slack の経費の承認・差戻しを、会社つきの窓口 expense_approve_c / expense_reject_c（申請の会社を渡す）経由にする。
-- 先に 2026-12-16_expense_corp_guard.sql を適用してあること（無いと Slack の経費承認が止まる）。変えるのは経費の承認・差戻しの2行だけ。ほかの種類（cost_transfer）・テスト用の行は変えない。
-- 会社が未設定の申請・その会社を扱えない人は止まり、理由が Slack に返る（既存の exception 処理で ok:false＋理由）。
begin;
CREATE OR REPLACE FUNCTION public.approval_slack_decide(p_kind text, p_id uuid, p_actor uuid, p_action text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  -- 2026-12-16: 会社が未設定の申請は、Slack では選べないので、画面で確認してもらう
  if e.corporation_id is null then return jsonb_build_object('ok', false, 'message', 'この申請は会社が未設定のため、Slackでは処理できません。経費申請の画面で確認してください'); end if;
  -- 画面と同じ関数を「押した本人」として実行する（この処理の中だけ）
  v_claims := current_setting('request.jwt.claims', true);
  v_sub := current_setting('request.jwt.claim.sub', true);
  begin
    perform set_config('request.jwt.claim.sub', u.id::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', u.id, 'role', 'authenticated')::text, true);
    if p_action = 'approve' then
      for x in select * from public.expense_approve_c(e.corporation_id, p_id, 'Slackで承認') loop
        if x.channel_kind = 'chatwork' then perform public.notify_route_send('chatwork', x.target, x.title || E'\n' || x.body); end if;
      end loop;
    else
      for x in select * from public.expense_reject_c(e.corporation_id, p_id, v_reason) loop
        if x.channel_kind = 'chatwork' then perform public.notify_route_send('chatwork', x.target, x.title || E'\n' || x.body); end if;
      end loop;
    end if;
    perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
    perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  exception when others then
    return jsonb_build_object('ok', false, 'message', sqlerrm);
  end;
  return jsonb_build_object('ok', true);
end $function$;
commit;
