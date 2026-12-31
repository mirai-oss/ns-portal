-- 勤怠の申請で「同じ」と扱うのを、同じ勤務（同じ店で時間が重なる）だけにする。順番: この SQL → EF attendance-request → 画面。
-- 戻し: 2026-12-31_attendance_request_overlap_ROLLBACK.sql（画面 → EF → SQL の順）
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
drop function public.sf_attendance_request_submit(uuid, text, uuid, uuid, date, timestamptz, timestamptz, text, timestamptz, timestamptz, timestamptz, timestamptz, text);
CREATE OR REPLACE FUNCTION public.sf_attendance_request_submit(p_actor uuid, p_kind text, p_store_id uuid, p_user_id uuid, p_work_date date, p_clock_in timestamp with time zone, p_clock_out timestamp with time zone, p_reason text, p_break_start_1 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_end_1 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_start_2 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_end_2 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_via text DEFAULT 'form'::text, p_record_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_name text; v_min numeric; v_break numeric := 0; l labor_cost_daily%rowtype; v_id uuid; r sf_attendance_requests%rowtype; v_cnt int;
begin
  select name into v_name from users where id = p_actor and is_active;
  if v_name is null then return jsonb_build_object('ok', false, 'code', 'no_actor', 'message', '申請者が管理システムに見つかりません'); end if;
  if p_kind not in ('add','fix') then return jsonb_build_object('ok', false, 'code', 'invalid', 'message', '種類は「勤怠追加」か「勤怠修正」です'); end if;
  if not (sf_can_request_as(p_actor, p_store_id) or p_actor = p_user_id) then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'この店舗の勤怠を申請する権限がありません');
  end if;
  if not exists (select 1 from users where id = p_user_id and is_active) then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', '対象の従業員が見つかりません');
  end if;
  if not exists (select 1 from stores where id = p_store_id and is_active) then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', '店舗が見つかりません');
  end if;
  if p_clock_in is null or p_clock_out is null or p_clock_out <= p_clock_in then
    return jsonb_build_object('ok', false, 'code', 'invalid_time', 'message', '退勤は出勤より後の時刻にしてください');
  end if;
  v_min := extract(epoch from (p_clock_out - p_clock_in)) / 60;
  if v_min > 24 * 60 then return jsonb_build_object('ok', false, 'code', 'invalid_time', 'message', '勤務は 24 時間以内にしてください'); end if;
  if (p_clock_in at time zone 'Asia/Tokyo')::date not between p_work_date - 1 and p_work_date + 1 then
    return jsonb_build_object('ok', false, 'code', 'invalid_time', 'message', '出勤日が勤務日と離れすぎています');
  end if;
  if p_work_date > (now() at time zone 'Asia/Tokyo')::date then
    return jsonb_build_object('ok', false, 'code', 'invalid_time', 'message', '未来の日付は申請できません');
  end if;
  if (p_break_start_1 is null) <> (p_break_end_1 is null) or (p_break_start_2 is null) <> (p_break_end_2 is null) then
    return jsonb_build_object('ok', false, 'code', 'invalid_break', 'message', '休憩は開始と終了の両方を入れてください');
  end if;
  if p_break_start_1 is null and p_break_start_2 is not null then
    return jsonb_build_object('ok', false, 'code', 'invalid_break', 'message', '休憩2 だけは入れられません（休憩1 に入れてください）');
  end if;
  if p_break_start_1 is not null then
    if p_break_end_1 <= p_break_start_1 or p_break_start_1 < p_clock_in or p_break_end_1 > p_clock_out then
      return jsonb_build_object('ok', false, 'code', 'invalid_break', 'message', '休憩1 は出勤〜退勤の間で、終了を開始より後にしてください');
    end if;
    v_break := v_break + extract(epoch from (p_break_end_1 - p_break_start_1)) / 60;
  end if;
  if p_break_start_2 is not null then
    if p_break_end_2 <= p_break_start_2 or p_break_start_2 < p_break_end_1 or p_break_end_2 > p_clock_out then
      return jsonb_build_object('ok', false, 'code', 'invalid_break', 'message', '休憩2 は休憩1 の後〜退勤の間で、終了を開始より後にしてください');
    end if;
    v_break := v_break + extract(epoch from (p_break_end_2 - p_break_start_2)) / 60;
  end if;
  if v_break > 4 * 60 then return jsonb_build_object('ok', false, 'code', 'invalid_break', 'message', '休憩の合計は 4 時間以内にしてください'); end if;
  if length(coalesce(trim(p_reason), '')) not between 1 and 300 then
    return jsonb_build_object('ok', false, 'code', 'invalid_reason', 'message', '理由を 300 字以内で入れてください');
  end if;
  if p_kind = 'fix' then
    select count(*) into v_cnt from labor_cost_daily where user_id = p_user_id and work_date = p_work_date;
    if v_cnt = 0 then
      return jsonb_build_object('ok', false, 'code', 'no_record', 'message', 'その日の勤怠実績がありません。「勤怠追加」で申請してください');
    end if;
    -- 2026-12-31: 同じ日に2件あるときは、画面で選んだ行。指定が無ければ、申請の時刻と重なる行・出勤が近い行
    if p_record_id is not null then
      select * into l from labor_cost_daily where id = p_record_id and user_id = p_user_id and work_date = p_work_date;
      if not found then return jsonb_build_object('ok', false, 'code', 'no_record', 'message', '選んだ勤怠が見つかりません。画面を開き直してください'); end if;
    else
      select * into l from labor_cost_daily where user_id = p_user_id and work_date = p_work_date
        order by (store_id = p_store_id) desc,
          (clock_in < p_clock_out and p_clock_in < coalesce(clock_out, 'infinity')) desc nulls last,
          abs(extract(epoch from (clock_in - p_clock_in))), clock_in limit 1;
    end if;
    if l.store_id <> p_store_id then
      return jsonb_build_object('ok', false, 'code', 'other_store', 'message', format('その日の勤怠実績は %s のものです。店舗を選び直してください', (select name from stores where id = l.store_id)));
    end if;
    -- 直した時刻が、同じ店の別の勤務と新しく重なるときは止める（もともと重なっている2件を直すのは通す）
    if exists (select 1 from labor_cost_daily x where x.user_id = l.user_id and x.work_date = l.work_date and x.store_id = l.store_id and x.id <> l.id
      and coalesce(x.clock_in, '-infinity') < p_clock_out and p_clock_in < coalesce(x.clock_out, 'infinity')
      and not (coalesce(x.clock_in, '-infinity') < coalesce(l.clock_out, 'infinity') and coalesce(l.clock_in, '-infinity') < coalesce(x.clock_out, 'infinity'))) then
      return jsonb_build_object('ok', false, 'code', 'exists', 'message', '同じ店の別の勤務と時間が重なります。時刻を確かめてください');
    end if;
  else
    -- 2026-12-31: 同じ店でも、時間が重ならなければ2回目の勤務として追加できる（接する時刻は重なりにしない）
    if exists (select 1 from labor_cost_daily x where x.user_id = p_user_id and x.work_date = p_work_date and x.store_id = p_store_id
                 and coalesce(x.clock_in, '-infinity') < p_clock_out and p_clock_in < coalesce(x.clock_out, 'infinity')) then
      return jsonb_build_object('ok', false, 'code', 'exists', 'message', '同じ店で時間が重なる勤怠があります。「勤怠修正」で申請してください');
    end if;
  end if;

  -- 2026-12-31: 承認待ちで止めるのは、同じ勤務の行か、同じ店で時間が重なる申請だけ（別の店・別の時間は出せる）
  if exists (select 1 from sf_attendance_requests q where q.user_id = p_user_id and q.work_date = p_work_date and q.status = 'pending'
               and ((p_kind = 'fix' and q.labor_cost_daily_id = l.id)
                 or (q.store_id = p_store_id and q.clock_in < p_clock_out and p_clock_in < q.clock_out))) then
    return jsonb_build_object('ok', false, 'code', 'already', 'message', '同じ勤務の申請が承認待ちです。承認か却下のあとに出し直してください');
  end if;

  insert into sf_attendance_requests (kind, store_id, user_id, work_date, labor_cost_daily_id, before, clock_in, clock_out,
      break_start_1, break_end_1, break_start_2, break_end_2, break_minutes, reason, requested_by, requested_via)
  values (p_kind, p_store_id, p_user_id, p_work_date, case when p_kind = 'fix' then l.id end,
      case when p_kind = 'fix' then jsonb_build_object('clock_in', l.clock_in, 'clock_out', l.clock_out, 'worked_minutes', l.worked_minutes,
        'break_start_1', l.break_start_1, 'break_end_1', l.break_end_1, 'break_start_2', l.break_start_2, 'break_end_2', l.break_end_2, 'break_minutes', l.break_minutes) end,
      p_clock_in, p_clock_out, p_break_start_1, p_break_end_1, p_break_start_2, p_break_end_2, round(v_break), trim(p_reason), p_actor, coalesce(p_via, 'form'))
  returning * into r;
  return jsonb_build_object('ok', true, 'request_id', r.id, 'kind', r.kind, 'summary', sf_attendance_request_summary(r), 'actor_name', v_name,
    'before', case when p_kind = 'fix' then format('%s−%s（%s）', to_char(l.clock_in at time zone 'Asia/Tokyo', 'HH24:MI'),
        case when (l.clock_out at time zone 'Asia/Tokyo')::date > (l.clock_in at time zone 'Asia/Tokyo')::date then '翌' else '' end || coalesce(to_char(l.clock_out at time zone 'Asia/Tokyo', 'HH24:MI'), '退勤なし'),
        sf_attendance_break_text(l.break_start_1, l.break_end_1, l.break_start_2, l.break_end_2)) end,
    'reason', r.reason);
end $function$;
revoke all on function public.sf_attendance_request_submit(uuid, text, uuid, uuid, date, timestamptz, timestamptz, text, timestamptz, timestamptz, timestamptz, timestamptz, text, uuid) from public, anon, authenticated;
grant execute on function public.sf_attendance_request_submit(uuid, text, uuid, uuid, date, timestamptz, timestamptz, text, timestamptz, timestamptz, timestamptz, timestamptz, text, uuid) to service_role;
drop function public.sf_attendance_request_submit_delete(uuid, uuid, uuid, date, text, text);
CREATE OR REPLACE FUNCTION public.sf_attendance_request_submit_delete(p_actor uuid, p_store_id uuid, p_user_id uuid, p_work_date date, p_reason text, p_via text DEFAULT 'form'::text, p_record_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_name text; l labor_cost_daily%rowtype; r sf_attendance_requests%rowtype; v_cnt int;
begin
  select name into v_name from users where id = p_actor and is_active;
  if v_name is null then return jsonb_build_object('ok', false, 'code', 'no_actor', 'message', '申請者が管理システムに見つかりません'); end if;
  if not (sf_can_request_as(p_actor, p_store_id) or p_actor = p_user_id) then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'この店舗の勤怠を申請する権限がありません');
  end if;
  if not exists (select 1 from users where id = p_user_id and is_active) then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', '対象の従業員が見つかりません');
  end if;
  if not exists (select 1 from stores where id = p_store_id and is_active) then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', '店舗が見つかりません');
  end if;
  if p_work_date is null or p_work_date > (now() at time zone 'Asia/Tokyo')::date then
    return jsonb_build_object('ok', false, 'code', 'invalid_time', 'message', '未来の日付は申請できません');
  end if;
  if length(coalesce(trim(p_reason), '')) not between 1 and 300 then
    return jsonb_build_object('ok', false, 'code', 'invalid_reason', 'message', '取消の理由を 300 字以内で入れてください（理由は必須です）');
  end if;
  select count(*) into v_cnt from labor_cost_daily where user_id = p_user_id and work_date = p_work_date;
  if v_cnt = 0 then return jsonb_build_object('ok', false, 'code', 'no_record', 'message', 'その日の勤怠実績がありません（取り消すものがありません）'); end if;
  if p_record_id is not null then
    select * into l from labor_cost_daily where id = p_record_id and user_id = p_user_id and work_date = p_work_date;
    if not found then return jsonb_build_object('ok', false, 'code', 'no_record', 'message', '選んだ勤怠が見つかりません。画面を開き直してください'); end if;
  else
    -- 行の指定が無いまま、同じ店に2件以上あるときは選ばない（古い画面が残っていても、別の勤務を消さない）
    if (select count(*) from labor_cost_daily where user_id = p_user_id and work_date = p_work_date and store_id = p_store_id) >= 2 then
      return jsonb_build_object('ok', false, 'code', 'ambiguous', 'message', 'この日は勤怠が2件以上あります。画面を開き直して、取り消す勤務を選んでください');
    end if;
    select * into l from labor_cost_daily where user_id = p_user_id and work_date = p_work_date order by (store_id = p_store_id) desc, clock_in limit 1;
  end if;
  if l.store_id <> p_store_id then
    return jsonb_build_object('ok', false, 'code', 'other_store', 'message', format('その日の勤怠実績は %s のものです。店舗を選び直してください', (select name from stores where id = l.store_id)));
  end if;
  if exists (select 1 from sf_attendance_requests q where q.user_id = p_user_id and q.work_date = p_work_date and q.status = 'pending'
               and (q.labor_cost_daily_id = l.id
                 or (q.store_id = l.store_id and q.clock_in < coalesce(l.clock_out, 'infinity') and coalesce(l.clock_in, '-infinity') < q.clock_out))) then
    return jsonb_build_object('ok', false, 'code', 'already', 'message', '同じ勤務の申請が承認待ちです。承認か却下のあとに出し直してください');
  end if;
  insert into sf_attendance_requests (kind, store_id, user_id, work_date, labor_cost_daily_id, before, before_meta, clock_in, clock_out,
      break_start_1, break_end_1, break_start_2, break_end_2, break_minutes, reason, requested_by, requested_via)
  values ('delete', p_store_id, p_user_id, p_work_date, l.id,
      jsonb_build_object('clock_in', l.clock_in, 'clock_out', l.clock_out, 'worked_minutes', l.worked_minutes,
        'break_start_1', l.break_start_1, 'break_end_1', l.break_end_1, 'break_start_2', l.break_start_2, 'break_end_2', l.break_end_2, 'break_minutes', l.break_minutes),
      jsonb_build_object('exists', true, 'labor_cost_daily_id', l.id, 'smaregi_shift_result_id', l.smaregi_shift_result_id,
        'source', l.source, 'row_updated_at', l.updated_at, 'manual_fixed', l.manual_fixed_at is not null, 'taken_at', now()),
      l.clock_in, case when l.clock_out is not null and l.clock_out > l.clock_in then l.clock_out else l.clock_in + interval '1 minute' end,
      l.break_start_1, l.break_end_1, l.break_start_2, l.break_end_2, coalesce(l.break_minutes, 0), trim(p_reason), p_actor, coalesce(p_via, 'form'))
  returning * into r;
  return jsonb_build_object('ok', true, 'request_id', r.id, 'kind', r.kind, 'summary', sf_attendance_request_summary(r), 'actor_name', v_name,
    'before', format('%s−%s（%s）', to_char(l.clock_in at time zone 'Asia/Tokyo', 'HH24:MI'),
        case when (l.clock_out at time zone 'Asia/Tokyo')::date > (l.clock_in at time zone 'Asia/Tokyo')::date then '翌' else '' end || coalesce(to_char(l.clock_out at time zone 'Asia/Tokyo', 'HH24:MI'), '退勤なし'),
        sf_attendance_break_text(l.break_start_1, l.break_end_1, l.break_start_2, l.break_end_2)),
    'reason', r.reason);
end $function$;
revoke all on function public.sf_attendance_request_submit_delete(uuid, uuid, uuid, date, text, text, uuid) from public, anon, authenticated;
grant execute on function public.sf_attendance_request_submit_delete(uuid, uuid, uuid, date, text, text, uuid) to service_role;
CREATE OR REPLACE FUNCTION public.sf_attendance_request_resubmit(p_request_id uuid, p_actor uuid, p_clock_in timestamp with time zone, p_clock_out timestamp with time zone, p_reason text, p_break_start_1 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_end_1 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_start_2 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_end_2 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_via text DEFAULT 'form'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r sf_attendance_requests%rowtype; l labor_cost_daily%rowtype; v_name text; v_reason text := trim(coalesce(p_reason, ''));
  v_chk jsonb; v_before jsonb; v_meta jsonb; v_route jsonb; v_old jsonb; v_same boolean; v_can boolean; v_state text;
begin
  select name into v_name from users where id = p_actor and is_active;
  if v_name is null then return jsonb_build_object('ok', false, 'code', 'no_actor', 'message', '操作者が管理システムに見つかりません'); end if;
  select * into r from sf_attendance_requests where id = p_request_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'この申請は見つかりません'); end if;
  if r.flow is distinct from 'two_stage' or r.status <> 'pending' or r.stage is distinct from 'returned' then
    return jsonb_build_object('ok', false, 'code', 'wrong_stage', 'message', '出し直せるのは、差戻しになっている申請だけです');
  end if;
  v_can := coalesce(p_actor = r.requested_by, false) or coalesce(p_actor = r.user_id, false) or coalesce(sf_can_manage_as(p_actor, r.store_id), false);
  if not v_can then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'この申請を出し直す権限がありません');
  end if;
  v_chk := sf_attendance_times_check(r.work_date, p_clock_in, p_clock_out, p_break_start_1, p_break_end_1, p_break_start_2, p_break_end_2);
  if coalesce((v_chk ->> 'ok')::boolean, false) is not true then return v_chk; end if;
  if length(v_reason) not between 1 and 300 then
    return jsonb_build_object('ok', false, 'code', 'invalid_reason', 'message', '理由を 300 字以内で入れてください');
  end if;
  if r.kind = 'fix' then
    select * into l from labor_cost_daily where id = r.labor_cost_daily_id;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'no_record', 'message', '元の勤怠が無くなっています。この申請は却下にして、「勤怠追加」で出し直してください');
    end if;
    select date_trunc('minute', l.clock_in) is not distinct from date_trunc('minute', p_clock_in)
       and date_trunc('minute', l.clock_out) is not distinct from date_trunc('minute', p_clock_out)
       and date_trunc('minute', l.break_start_1) is not distinct from date_trunc('minute', p_break_start_1)
       and date_trunc('minute', l.break_end_1) is not distinct from date_trunc('minute', p_break_end_1)
       and date_trunc('minute', l.break_start_2) is not distinct from date_trunc('minute', p_break_start_2)
       and date_trunc('minute', l.break_end_2) is not distinct from date_trunc('minute', p_break_end_2)
      into v_same;
    if exists (select 1 from labor_cost_daily x where x.user_id = l.user_id and x.work_date = l.work_date and x.store_id = l.store_id and x.id <> l.id
      and coalesce(x.clock_in, '-infinity') < p_clock_out and p_clock_in < coalesce(x.clock_out, 'infinity')
      and not (coalesce(x.clock_in, '-infinity') < coalesce(l.clock_out, 'infinity') and coalesce(l.clock_in, '-infinity') < coalesce(x.clock_out, 'infinity'))) then
      return jsonb_build_object('ok', false, 'code', 'exists', 'message', '同じ店の別の勤務と時間が重なります。時刻を確かめてください');
    end if;
    if v_same then
      return jsonb_build_object('ok', false, 'code', 'no_change', 'message', '修正前から変わっていません。直す時刻を入れてから出し直してください');
    end if;
    v_before := jsonb_build_object('clock_in', l.clock_in, 'clock_out', l.clock_out, 'worked_minutes', l.worked_minutes,
      'break_start_1', l.break_start_1, 'break_end_1', l.break_end_1, 'break_start_2', l.break_start_2, 'break_end_2', l.break_end_2, 'break_minutes', l.break_minutes);
    v_meta := jsonb_build_object('exists', true, 'labor_cost_daily_id', l.id, 'smaregi_shift_result_id', l.smaregi_shift_result_id,
      'source', l.source, 'row_updated_at', l.updated_at, 'manual_fixed', l.manual_fixed_at is not null, 'taken_at', now());
  else
    if exists (select 1 from labor_cost_daily x where x.user_id = r.user_id and x.work_date = r.work_date and x.store_id = r.store_id
                 and coalesce(x.clock_in, '-infinity') < p_clock_out and p_clock_in < coalesce(x.clock_out, 'infinity')) then
      return jsonb_build_object('ok', false, 'code', 'exists', 'message', 'その日の打刻がすでに登録されています。この申請は却下にして、「勤怠修正」で出し直してください');
    end if;
    v_before := null;
    v_meta := jsonb_build_object('exists', false, 'taken_at', now());
  end if;
  v_route := sf_attendance_request_route(r.store_id, r.requested_by, r.user_id);
  v_old := jsonb_build_object('clock_in', r.clock_in, 'clock_out', r.clock_out, 'break_start_1', r.break_start_1, 'break_end_1', r.break_end_1,
                              'break_start_2', r.break_start_2, 'break_end_2', r.break_end_2, 'reason', r.reason);
  perform set_config('sf_att.op', r.id::text, true);
  update sf_attendance_requests
     set clock_in = p_clock_in, clock_out = p_clock_out, break_start_1 = p_break_start_1, break_end_1 = p_break_end_1,
         break_start_2 = p_break_start_2, break_end_2 = p_break_end_2, break_minutes = (v_chk ->> 'break_minutes')::numeric, reason = v_reason,
         before = v_before, before_meta = v_meta, source_changed_at = null, source_change = null,
         round = r.round + 1, stage = v_route ->> 'stage', first_approver_id = nullif(v_route ->> 'first_approver_id', '')::uuid,
         first_skipped = coalesce((v_route ->> 'first_skipped')::boolean, false),
         first_decided_by = null, first_decided_at = null, first_note = null,
         final_requested_at = case when v_route ->> 'stage' = 'final_wait' then now() end,
         reminded_at = null, remind_count = 0, updated_at = now()
   where id = r.id;
  insert into sf_attendance_request_events(request_id, actor, action, via, note, data)
  values (r.id, p_actor, 'resubmitted', p_via, v_reason, jsonb_build_object('round', r.round + 1, 'old', v_old, 'before', v_before,
    'after', jsonb_build_object('clock_in', p_clock_in, 'clock_out', p_clock_out, 'break_start_1', p_break_start_1, 'break_end_1', p_break_end_1,
                                'break_start_2', p_break_start_2, 'break_end_2', p_break_end_2)));
  perform set_config('sf_att.op', '', true);
  select sf_attendance_request_state(x) into v_state from sf_attendance_requests x where x.id = r.id;
  return jsonb_build_object('ok', true, 'request_id', r.id, 'state', v_state, 'round', r.round + 1, 'actor_name', v_name);
end $function$;
CREATE OR REPLACE FUNCTION public.sf_attendance_request_source_check(p_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c_cols constant text[] := array['clock_in', 'clock_out', 'break_start_1', 'break_end_1', 'break_start_2', 'break_end_2'];
  r sf_attendance_requests%rowtype; l labor_cost_daily%rowtype; v_cur jsonb; v_col text; v_same boolean := true;
begin
  select * into r from sf_attendance_requests where id = p_request_id;
  if not found then return jsonb_build_object('state', 'not_found'); end if;
  if r.status <> 'pending' then return jsonb_build_object('state', 'na'); end if;
  if r.kind = 'add' then
    select * into l from labor_cost_daily x where x.user_id = r.user_id and x.work_date = r.work_date and x.store_id = r.store_id
       and coalesce(x.clock_in, '-infinity') < r.clock_out and r.clock_in < coalesce(x.clock_out, 'infinity') order by x.clock_in limit 1;
    if not found then return jsonb_build_object('state', 'same'); end if;
  else
    select * into l from labor_cost_daily where id = r.labor_cost_daily_id;
    if not found then return jsonb_build_object('state', 'gone'); end if;
  end if;
  v_cur := jsonb_build_object('clock_in', l.clock_in, 'clock_out', l.clock_out, 'break_start_1', l.break_start_1, 'break_end_1', l.break_end_1,
                              'break_start_2', l.break_start_2, 'break_end_2', l.break_end_2, 'break_minutes', l.break_minutes);
  if r.kind = 'add' then return jsonb_build_object('state', 'appeared', 'current', v_cur); end if;
  foreach v_col in array c_cols loop
    if date_trunc('minute', nullif(r.before ->> v_col, '')::timestamptz) is distinct from date_trunc('minute', nullif(v_cur ->> v_col, '')::timestamptz) then
      v_same := false;
    end if;
  end loop;
  if r.kind = 'fix' and exists (select 1 from labor_cost_daily x where x.user_id = l.user_id and x.work_date = l.work_date and x.store_id = l.store_id and x.id <> l.id
    and coalesce(x.clock_in, '-infinity') < r.clock_out and r.clock_in < coalesce(x.clock_out, 'infinity')
    and not (coalesce(x.clock_in, '-infinity') < coalesce(l.clock_out, 'infinity') and coalesce(l.clock_in, '-infinity') < coalesce(x.clock_out, 'infinity'))) then
    return jsonb_build_object('state', 'changed', 'current', v_cur);
  end if;
  if v_same then return jsonb_build_object('state', 'same'); end if;
  return jsonb_build_object('state', 'changed', 'current', v_cur);
end $function$;
CREATE OR REPLACE FUNCTION public.sf_attendance_fix_request(p_alert_id uuid, p_actor uuid, p_clock_in timestamp with time zone, p_clock_out timestamp with time zone, p_reason text, p_via text DEFAULT 'slack'::text, p_break_start_1 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_end_1 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_start_2 timestamp with time zone DEFAULT NULL::timestamp with time zone, p_break_end_2 timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_set jsonb; a sf_attendance_alerts%rowtype; v_res jsonb; v_req uuid; v_name text; v_prev text;
begin
  select value into v_set from app_settings where key = 'attendance_request_flow';
  if not (coalesce((v_set -> 'thread') = 'true'::jsonb, false) and coalesce((v_set -> 'two_stage') = 'true'::jsonb, false)) then
    return public.sf_attendance_fix_request_legacy(p_alert_id, p_actor, p_clock_in, p_clock_out, p_reason, p_via,
      p_break_start_1, p_break_end_1, p_break_start_2, p_break_end_2);
  end if;
  select name into v_name from users where id = p_actor and is_active;
  if v_name is null then return jsonb_build_object('ok', false, 'code', 'no_actor', 'message', '操作者が管理システムに見つかりません'); end if;
  select * into a from sf_attendance_alerts where id = p_alert_id for update;   -- 行ロック: 同時に 2 回押されても、申請は 1 つだけ
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'この勤怠確認は見つかりません'); end if;
  if a.request_id is not null and a.status = 'fix_requested' then
    return jsonb_build_object('ok', false, 'code', 'already', 'message', 'この勤怠確認は、すでに修正申請が出ています（承認待ち）', 'request_id', a.request_id);
  end if;
  if a.status not in ('open', 'confirmed') then
    select name into v_prev from users where id = coalesce(a.requested_by, a.decided_by);
    return jsonb_build_object('ok', false, 'code', 'already', 'message', format('この勤怠確認はすでに処理されています（%s・%s）', a.status, coalesce(v_prev, '-')));
  end if;
  if not sf_can_request_as(p_actor, a.store_id) then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'message', 'この店舗の勤怠を修正する権限がありません');
  end if;
  -- 時刻・休憩・理由の検査と、申請の作成（2 段階の流れ・一次承認者の決定は、申請の表のトリガーが行う）
  v_res := public.sf_attendance_request_submit(p_actor, 'fix', a.store_id, a.user_id, a.work_date, p_clock_in, p_clock_out, p_reason,
    p_break_start_1, p_break_end_1, p_break_start_2, p_break_end_2, coalesce(p_via, 'form'), a.labor_cost_daily_id);
  if coalesce((v_res ->> 'ok')::boolean, false) is not true then return v_res; end if;
  v_req := (v_res ->> 'request_id')::uuid;
  update sf_attendance_alerts
     set status = 'fix_requested', request_id = v_req, proposed_clock_in = p_clock_in, proposed_clock_out = p_clock_out, fix_reason = trim(p_reason),
         proposed_break_start_1 = p_break_start_1, proposed_break_end_1 = p_break_end_1,
         proposed_break_start_2 = p_break_start_2, proposed_break_end_2 = p_break_end_2,
         requested_by = p_actor, requested_at = now(), updated_at = now()
   where id = a.id;
  return jsonb_build_object('ok', true, 'alert_id', a.id, 'request_id', v_req, 'summary', sf_attendance_alert_summary(a), 'actor_name', v_name,
    'proposed', v_res ->> 'summary', 'reason', trim(p_reason), 'notification_ids', to_jsonb(a.notification_ids));
end $function$;
notify pgrst, 'reload schema';
commit;
