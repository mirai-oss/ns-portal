-- 2026-12-12 担当D: 二重の承認・差し戻しを止める（入社後の通勤確認・扶養/年末調整）。関数3つの差し替えのみ（表・列は変えない）。
-- 戻し方: 2026-12-12_double_decision_guard_ROLLBACK.sql（元の定義）。

CREATE OR REPLACE FUNCTION public.onboarding_commute_decide(p_user uuid, p_decision text, p_fare integer, p_note text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; c employee_commute%rowtype; v_before jsonb; v_wf uuid; v_via text;
begin
  /*contact-1130*/ v_actor := case when auth.uid() is null and p_actor is null and p_decision = 'approved' and public.onboarding_is_service() then null else public.onboarding_resolve_actor(p_actor) end;
  if p_decision not in ('approved','rejected','person_review','hq_review') then raise exception '不正な判断です'; end if;
  select * into c from employee_commute where user_id = p_user for update;
  if c.user_id is null then raise exception '通勤情報がありません'; end if;
  -- 2026-12-12 二重の判断を止める: 本部の人がすでに「承認」したものを、あとから「差し戻し」で上書きしない。
  --   （自動承認の取り消し＝承認者が空のものは、今までどおり差し戻せる／差し戻し後の承認・同じ承認のやり直しも今までどおり）
  --   呼び出し側（slack-interact・onboarding-notify）は error を見て「記録できませんでした」と出すので、例外で止める。
  if c.judgement = 'approved' and c.approved_by is not null and p_decision = 'rejected' then
    raise exception 'この通勤の確認は、すでに本部が「承認」しています（差し戻せません）';
  end if;
  if p_decision = 'approved' and (p_fare is null or p_fare < 0) then raise exception '承認する片道額を指定してください'; end if;
  v_wf := c.workflow_id;
  if v_wf is null then select id into v_wf from onboarding_workflows where user_id = p_user; end if;
  v_via := case when auth.uid() is null and p_actor is null then 'auto' when auth.uid() is null then 'slack' else 'nippo' end;
  v_before := jsonb_build_object('judgement', c.judgement, 'approved_fare', c.approved_fare);
  update employee_commute set judgement = p_decision, workflow_id = coalesce(workflow_id, v_wf),
         approved_fare = case when p_decision = 'approved' then p_fare else approved_fare end,
         approved_by = case when p_decision = 'approved' then v_actor else approved_by end,
         approved_at = case when p_decision = 'approved' then now() else approved_at end,
         approve_note = coalesce(p_note, approve_note), updated_at = now()
   where user_id = p_user;
  if v_wf is not null then
    insert into onboarding_events(workflow_id, item_key, kind, actor_id, via, before, after)
    values (v_wf, 'commute_check', 'commute.decided', v_actor, v_via, v_before, jsonb_build_object('judgement', p_decision, 'approved_fare', p_fare, 'note', p_note));
    if p_decision = 'approved' then
      perform onboarding_set_item(v_wf, 'commute_check', 'completed', jsonb_build_object('approved_fare', p_fare, 'verified', null), v_actor, v_via, null);
    elsif p_decision = 'rejected' then
      perform onboarding_set_item(v_wf, 'commute_check', 'manual_required', jsonb_build_object('rejected', true), v_actor, v_via, coalesce(p_note, '本部が差し戻し'));
    end if;
  end if;
  return jsonb_build_object('ok', true, 'judgement', p_decision, 'approved_fare', p_fare, 'workflow_id', v_wf);
end $function$;

CREATE OR REPLACE FUNCTION public.onboarding_post_join_reject(p_user uuid, p_track text, p_year integer, p_actor uuid DEFAULT NULL::uuid, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; v_year int; v_status text;
begin
  v_actor := public.onboarding_resolve_actor(p_actor);
  if p_track not in ('dependents','year_end') then raise exception 'track が不正です'; end if;
  v_year := case when p_track = 'dependents' then 0 else coalesce(p_year, public.post_join_year_default()) end;
  -- 2026-12-12 二重の判断を止める: 行をロックし、すでに承認されたものは差し戻さない
  select status into v_status from employee_post_join_status where user_id = p_user and track = p_track and target_year = v_year for update;
  if v_status = 'approved' then
    return jsonb_build_object('ok', false, 'code', 'already', 'error', 'すでに承認されています（差し戻せません）');
  end if;
  perform public.post_join_set_status_i(p_user, p_track, v_year, 'pending', v_actor, 'rejected', coalesce(p_note, '本部が差し戻し'));
  return jsonb_build_object('ok', true, 'status', 'pending', 'target_year', v_year);
end $function$;

CREATE OR REPLACE FUNCTION public.onboarding_post_join_approve(p_user uuid, p_track text, p_year integer, p_actor uuid DEFAULT NULL::uuid, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_actor uuid; v_year int; v_status text; v_n int;
begin
  v_actor := public.onboarding_resolve_actor(p_actor);
  if p_track not in ('dependents','year_end') then raise exception 'track が不正です'; end if;
  v_year := case when p_track = 'dependents' then 0 else coalesce(p_year, public.post_join_year_default()) end;
  select status into v_status from employee_post_join_status where user_id = p_user and track = p_track and target_year = v_year for update;   -- 2026-12-12 同時に押されても1件ずつ処理する（2回目は『承認済みのやり直し』として今までどおり通る）
  if v_status is null or v_status not in ('submitted','error','approved') then
    return jsonb_build_object('ok', false, 'error', '提出待ちではありません（状態: ' || coalesce(v_status, '未提出') || '）');
  end if;
  perform public.post_join_set_status_i(p_user, p_track, v_year, 'approved', v_actor, 'approved', p_note);
  if p_track = 'dependents' then select count(*) into v_n from employee_dependents where user_id = p_user and is_active and source <> 'smaregi_snapshot'; else v_n := 1; end if;
  return jsonb_build_object('ok', true, 'status', 'approved', 'target_year', v_year, 'can_enqueue', v_n > 0);
end $function$;

