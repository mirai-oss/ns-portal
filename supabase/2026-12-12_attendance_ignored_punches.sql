-- 2026-12-12 担当D: 「この打刻は無視する」目印＋スマレジで手で消す作業の本部タスク
-- 背景: スマレジが管理番号を教えない打刻（管理システムでは合成ID R<スタッフID>_<出勤14桁>）は、取消が承認されても API で消せない。
--       消せないまま同期すると毎朝管理システムに戻ってくるので、目印を付けて取り込まない。スマレジ側は人が手で消す（本部タスク）。
-- 追加するもの: 表1・関数1（既存の表・関数は変えない）。戻し方: 末尾のコメント参照。
begin;

create table if not exists public.sf_attendance_ignored_punches (
  shift_key  text primary key,                      -- labor_cost_daily.smaregi_shift_result_id と同じ形（既定外の契約は '契約ID:' 前置）
  user_id    uuid,
  work_date  date,
  request_id uuid,
  created_at timestamptz not null default now()
);
alter table public.sf_attendance_ignored_punches enable row level security;   -- 方針なし＝画面からは読み書きできない（サーバー専用）
revoke all on public.sf_attendance_ignored_punches from anon, authenticated;

create or replace function public.sf_attendance_manual_delete_task(p_request_id uuid, p_shift_key text, p_contract_id text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r record; v_name text; v_store text; v_corp text; v_task uuid; v_assignee uuid;
        v_due date := (now() at time zone 'Asia/Tokyo')::date + 1; v_in text; v_out text;
begin
  if not public.onboarding_is_service() and current_user not in ('postgres','supabase_admin') then
    return jsonb_build_object('ok', false, 'error', '権限がありません');
  end if;
  select * into r from public.sf_attendance_requests where id = p_request_id;
  if not found then return jsonb_build_object('ok', false, 'error', '申請が見つかりません'); end if;
  -- 1) 目印（以後の同期で取り込まない）
  if coalesce(p_shift_key, '') <> '' then
    insert into public.sf_attendance_ignored_punches(shift_key, user_id, work_date, request_id)
    values (p_shift_key, r.user_id, r.work_date, r.id) on conflict (shift_key) do nothing;
  end if;
  -- 2) 本部タスク（同じ申請では1件だけ）
  select id into v_task from public.hq_tasks where notes = 'sf_att_del:' || r.id::text limit 1;
  if v_task is not null then return jsonb_build_object('ok', true, 'task_id', v_task, 'existing', true); end if;
  select name into v_name from public.users where id = r.user_id;
  select name into v_store from public.stores where id = r.store_id;
  v_corp := case p_contract_id when 'sdm155v1' then 'LiveGate' else 'トーホー' end;
  v_in  := to_char((r.before ->> 'clock_in')::timestamptz  at time zone 'Asia/Tokyo', 'HH24:MI');
  v_out := to_char((r.before ->> 'clock_out')::timestamptz at time zone 'Asia/Tokyo', 'HH24:MI');
  select id into v_assignee from public.users where name = '青山純' and is_active limit 1;
  if v_assignee is null then select id into v_assignee from public.users where role = 'HQ' and is_active order by created_at limit 1; end if;
  insert into public.hq_tasks(title, corp, freq, target_date, due_date, notes, description, visibility, created_by, related_user_id)
  values ('スマレジの打刻を手で消す（' || coalesce(v_name, '?') || 'さん・' || coalesce(v_store, '?') || '・' || to_char(r.work_date, 'FMMM/FMDD') || '）',
          v_corp, 'once', (now() at time zone 'Asia/Tokyo')::date, v_due, 'sf_att_del:' || r.id::text,
          '出勤取消が承認されましたが、この打刻はスマレジの API では消せませんでした。' || E'\n'
          || '対象: ' || coalesce(v_name, '?') || 'さん・' || coalesce(v_store, '?') || '・' || to_char(r.work_date, 'YYYY/MM/DD') || '・出勤' || coalesce(v_in, '?') || '・退勤' || coalesce(v_out, '?') || E'\n'
          || '理由: ' || coalesce(r.reason, '') || E'\n'
          || 'やること: スマレジのタイムカード管理画面で、上の打刻を1件だけ消してください。' || E'\n'
          || '管理システム側では、この打刻を取り込まない設定を入れてあります（消し忘れても管理システムの集計には戻りません）。',
          'all', r.decided_by, r.user_id)
  returning id into v_task;
  insert into public.hq_task_steps(task_id, title, assignee_id, sort_order, kind, due_date)
  values (v_task, 'スマレジのタイムカード管理画面で、該当の打刻を消す', v_assignee, 10, 'step', v_due);
  return jsonb_build_object('ok', true, 'task_id', v_task);
end $$;
revoke all on function public.sf_attendance_manual_delete_task(uuid, text, text) from public, anon, authenticated;
grant execute on function public.sf_attendance_manual_delete_task(uuid, text, text) to service_role;

commit;
-- 戻し方: drop function public.sf_attendance_manual_delete_task(uuid, text, text); drop table public.sf_attendance_ignored_punches;
