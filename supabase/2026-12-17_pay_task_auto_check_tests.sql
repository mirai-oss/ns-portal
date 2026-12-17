-- 取り消し前提の試験（最後に rollback。通知は数えるだけの別関数に差し替えて、実際には送らない）。社長の権限で入れ替えて流す
begin;
select set_config('request.jwt.claims', json_build_object('sub',(select id from users where role='CEO' and is_active order by id limit 1),'role','authenticated')::text, true);
create temp table _t(n serial, k text, v text) on commit drop;
create temp table _notify(txt text) on commit drop;
create or replace function public.notify_lark(p_text text) returns void language plpgsql as $f$ begin insert into _notify values (left(p_text, 30)); end $f$;   -- この試験の中だけ（rollback で元に戻る）
-- 【下書き・まだ流していない】振込済みの印を付ける処理を、バッチの法人に対応する事業者（tenant）の仕訳の行だけで選ぶ（2026-12-17・担当D）
--   問題: 兼務の人（トーホーとLiveGateの両方に仕訳の行がある人）は、「その月に仕訳の行が2つ以上」で触らない決まりのため、どちらの法人でも印が付かない。
--   直し: バッチの法人に対応する事業者の行だけを数えて選ぶ。その法人の行が1つなら付ける。2つ以上のときだけ触らない。法人が分からない（対応の無い）ときは従来どおり。
--   外す側（payroll_transfer_paid_unmark__impl）は、印を付けたときに控えた仕訳の行の番号で外すので、変更不要。
--   戻し方: 2026-12-17_paid_backfill_by_tenant_ROLLBACK.sql（元の関数に戻し、補助の関数を消す）。印はそのまま残る（付けた印は、画面の取り消し／unmark で外せる）。
create or replace function public.payroll_corp_tenant(p_corp uuid) returns text language sql stable security definer set search_path = public as $$
  select case c.corp_code when 'toho' then 'default' when 'livegate' then 'livegate' else null end from corporations c where c.id = p_corp
$$;
revoke all on function public.payroll_corp_tenant(uuid) from public, anon;
grant execute on function public.payroll_corp_tenant(uuid) to authenticated, service_role;
CREATE OR REPLACE FUNCTION public.payroll_transfer_paid_backfill__impl(p_batch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid(); v_b payroll_transfer_batches%rowtype; v_l record; v_n integer; v_j payroll_journal_records%rowtype;
  v_at timestamptz; v_by uuid; v_tenant text;
  v_marked integer := 0; v_already integer := 0; v_no_journal integer := 0; v_multi integer := 0; v_done_before integer := 0; v_not_final integer := 0;
begin
  if not (public.payroll_recon_is_service() or (v_uid is not null and public.payroll_pay_can() is true)) then raise exception '権限がありません（給与の担当者としてログインしてください）'; end if;   -- 2026-12-08: 自動の反映（service_role）も通す
  select * into v_b from payroll_transfer_batches b where b.id = p_batch_id;
  if v_b.id is null then raise exception 'バッチが見つかりません'; end if;
  perform pg_advisory_xact_lock(hashtext('payroll_transfer_paid_backfill:' || p_batch_id::text));
  v_tenant := public.payroll_corp_tenant(v_b.corporation_id);   -- このバッチの法人に対応する仕訳の事業者（トーホー=default・LiveGate=livegate）。分からない法人は null＝従来どおり（月に2行以上は触らない）

  for v_l in select l.id, l.user_id, l.year_month, l.line_status from payroll_transfer_batch_lines l where l.batch_id = p_batch_id order by l.user_id loop
    if v_l.line_status not in ('completed', 'manual_confirmed') then v_not_final := v_not_final + 1; continue; end if;   -- 完了でない行は触らない
    if exists (select 1 from payroll_transfer_paid_marks m where m.line_id = v_l.id and m.cleared_at is null) then v_done_before := v_done_before + 1; continue; end if;
    select count(*) into v_n from payroll_journal_records j where j.user_id = v_l.user_id and j.year_month = v_l.year_month and (v_tenant is null or j.tenant_id = v_tenant);
    if v_n = 0 then v_no_journal := v_no_journal + 1; continue; end if;       -- 仕訳の行が無い人は触らない
    if v_n > 1 then v_multi := v_multi + 1; continue; end if;                 -- その月に仕訳の行が 2 つ以上ある人は、どれか決められないので触らない
    select * into v_j from payroll_journal_records j where j.user_id = v_l.user_id and j.year_month = v_l.year_month and (v_tenant is null or j.tenant_id = v_tenant) for update;
    if v_j.paid_at is not null then v_already := v_already + 1; continue; end if;   -- すでに印がある行は触らない
    -- 印の日時と人: 手動確認ならその確認の日時と確認者。そうでなければ、バッチの完了の日時
    select c.confirmed_at, c.confirmed_by into v_at, v_by
      from payroll_transfer_manual_confirmations c where c.line_id = v_l.id and c.action = 'confirm' order by c.confirmed_at desc limit 1;
    v_at := coalesce(v_at, v_b.completed_at, now());
    update payroll_journal_records j set paid_at = v_at, paid_by = v_by where j.id = v_j.id and j.paid_at is null;
    insert into payroll_transfer_paid_marks(line_id, batch_id, journal_record_id, user_id, year_month, paid_at_set, paid_by_set, basis, marked_by)
    values (v_l.id, p_batch_id, v_j.id, v_l.user_id, v_l.year_month, v_at, v_by, v_l.line_status, v_uid)
    on conflict (line_id) do update set journal_record_id = excluded.journal_record_id, paid_at_set = excluded.paid_at_set, paid_by_set = excluded.paid_by_set,
      basis = excluded.basis, marked_by = excluded.marked_by, marked_at = now(), cleared_at = null, cleared_by = null, cleared_reason = null;
    v_marked := v_marked + 1;
  end loop;
  return jsonb_build_object('ok', true, 'marked', v_marked, 'already_paid', v_already, 'marked_before', v_done_before, 'no_journal', v_no_journal,
                            'multiple_journal_rows', v_multi, 'not_final', v_not_final);
end $function$;
-- 【下書き・まだ流していない】振込照合で確認済みの人の、本部タスク「給料振込」のチェックを自動で付ける（2026-12-17・担当D）
--   背景: 照合（backfill）は給与の「振込済」の印だけを書き、「給料振込」（工程「振込完了を確認」）のチェックは画面の［振込完了にする］を押したときだけ付く。
--         このため、照合が完了しても本部タスクは1件も進まない（11月分トーホーは53件・済み0件）。
--   やること: ①照合の完了（自動・人の確認）のとき、その法人・その月の「給料振込」のチェックを、確認済み（completed／manual_confirmed）の人だけ付ける。
--            人の名前で1件だけ一致するときだけ付ける（同じ名前・一致なしは付けず、件数を返す）。すでに人が付けたチェックは触らない（記録しない）。
--            ②全員そろったときだけ工程を完了にする（タスクの状態は既存のしくみが工程から計算する）。完了の知らせは1回だけ。
--            ③照合の印を外すとき（payroll_transfer_paid_unmark）、同じ行の、照合が付けたチェックだけを外す。外して全員そろわなくなったら工程を未完了に戻す。
--   付けたものは payroll_transfer_paytask_checks に残る（source=auto／manual・だれがいつ）。タスクの履歴にも「自動照合」と1回書く。
--   戻し方: 2026-12-17_pay_task_auto_check_ROLLBACK.sql（2つの関数を元に戻し、新しい関数と表を消す。付けたチェックは残る→画面で外すか、unmark）。
create table if not exists public.payroll_transfer_paytask_checks (
  line_id uuid primary key references public.payroll_transfer_batch_lines(id),
  batch_id uuid not null, item_id uuid not null, task_id uuid not null, step_id uuid not null,
  checked_at_set timestamptz not null, checked_by_set uuid, source text not null default 'auto' check (source in ('auto','manual')),
  marked_by uuid, marked_at timestamptz not null default now(),
  cleared_at timestamptz, cleared_by uuid, cleared_reason text);
alter table public.payroll_transfer_paytask_checks enable row level security;
revoke all on table public.payroll_transfer_paytask_checks from anon, authenticated;
comment on table public.payroll_transfer_paytask_checks is '照合が付けた「給料振込」タスクのチェックの控え（外すときは、付けたチェックと同じときだけ外す）。氏名・金額は持たない';

create or replace function public.payroll_transfer_pay_task_check__impl(p_batch_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $function$
declare
  v_uid uuid := auth.uid(); v_b payroll_transfer_batches%rowtype; v_link payroll_task_links%rowtype; v_l record; v_name text; v_same integer; v_items integer;
  v_item hq_step_checklist_items%rowtype; v_by uuid; v_at timestamptz; v_src text;
  v_checked integer := 0; v_already integer := 0; v_no_item integer := 0; v_ambiguous integer := 0; v_not_final integer := 0; v_before integer := 0;
  v_total integer; v_done integer; v_title text; v_was_done boolean; v_completed boolean := false;
begin
  if not (public.payroll_recon_is_service() or (v_uid is not null and public.payroll_pay_can() is true)) then raise exception '権限がありません（給与の担当者としてログインしてください）'; end if;
  select * into v_b from payroll_transfer_batches b where b.id = p_batch_id;
  if v_b.id is null then raise exception 'バッチが見つかりません'; end if;
  select * into v_link from payroll_task_links k where k.year_month = v_b.year_month and k.kind = 'transfer' and k.corporation_id = v_b.corporation_id order by k.task_id limit 1;
  if v_link.step_id is null then return jsonb_build_object('ok', false, 'reason', 'no_task', 'message', 'この対象月・法人の「給料振込」のタスクがありません'); end if;
  select t.title, (t.status = 'done') into v_title, v_was_done from hq_tasks t where t.id = v_link.task_id and t.deleted_at is null;
  if v_title is null then return jsonb_build_object('ok', false, 'reason', 'no_task', 'message', '「給料振込」のタスクが見つかりません'); end if;
  perform pg_advisory_xact_lock(hashtext('payroll_transfer_pay_task_check:' || p_batch_id::text));
  for v_l in select l.id, l.user_id, l.line_status from payroll_transfer_batch_lines l where l.batch_id = p_batch_id order by l.user_id loop
    if v_l.line_status not in ('completed', 'manual_confirmed') then v_not_final := v_not_final + 1; continue; end if;
    if exists (select 1 from payroll_transfer_paytask_checks c where c.line_id = v_l.id and c.cleared_at is null) then v_before := v_before + 1; continue; end if;
    select replace(replace(u.name, ' ', ''), chr(12288), '') into v_name from users u where u.id = v_l.user_id;
    if coalesce(v_name, '') = '' then v_no_item := v_no_item + 1; continue; end if;
    select count(*) into v_same from payroll_transfer_batch_lines l2 join users u2 on u2.id = l2.user_id
     where l2.batch_id = p_batch_id and replace(replace(u2.name, ' ', ''), chr(12288), '') = v_name;
    select count(*) into v_items from hq_step_checklist_items i where i.step_id = v_link.step_id and replace(replace(i.title, ' ', ''), chr(12288), '') = v_name;
    if v_items = 0 then v_no_item := v_no_item + 1; continue; end if;
    if v_same > 1 or v_items > 1 then v_ambiguous := v_ambiguous + 1; continue; end if;
    select * into v_item from hq_step_checklist_items i where i.step_id = v_link.step_id and replace(replace(i.title, ' ', ''), chr(12288), '') = v_name for update;
    if v_item.checked_at is not null then v_already := v_already + 1; continue; end if;   -- 人が付けたチェックは、そのまま（記録もしない＝外す処理の対象にならない）
    select c.confirmed_by into v_by from payroll_transfer_manual_confirmations c where c.line_id = v_l.id and c.action = 'confirm' order by c.confirmed_at desc limit 1;
    v_src := case when v_by is not null then 'manual' else 'auto' end;
    v_by := coalesce(v_by, v_uid); v_at := now();
    update hq_step_checklist_items i set checked_at = v_at, checked_by = v_by where i.id = v_item.id and i.checked_at is null;
    insert into payroll_transfer_paytask_checks(line_id, batch_id, item_id, task_id, step_id, checked_at_set, checked_by_set, source, marked_by)
    values (v_l.id, p_batch_id, v_item.id, v_link.task_id, v_link.step_id, v_at, v_by, v_src, v_uid)
    on conflict (line_id) do update set batch_id = excluded.batch_id, item_id = excluded.item_id, task_id = excluded.task_id, step_id = excluded.step_id,
      checked_at_set = excluded.checked_at_set, checked_by_set = excluded.checked_by_set, source = excluded.source, marked_by = excluded.marked_by,
      marked_at = now(), cleared_at = null, cleared_by = null, cleared_reason = null;
    v_checked := v_checked + 1;
  end loop;
  if v_checked > 0 then
    insert into hq_task_activity(task_id, actor_id, kind, detail)
    values (v_link.task_id, v_uid, 'comment', '振込照合で確認済みの ' || v_checked || ' 名に、チェックを入れました（銀行の振込結果と照合した人だけ・自動照合）');
  end if;
  select count(*), count(*) filter (where i.checked_at is not null) into v_total, v_done from hq_step_checklist_items i where i.step_id = v_link.step_id;
  if v_total > 0 and v_total = v_done then   -- 1人でも未チェックなら、完了にしない
    begin
      update hq_task_steps s set completed_at = coalesce(s.completed_at, now()), completed_by = coalesce(s.completed_by, v_uid) where s.id = v_link.step_id;
      v_completed := true;
      if v_was_done is not true then
        begin perform notify_lark('✅ ' || v_title || ' が完了しました（全' || v_total || '件チェック済み）'); exception when others then null; end;   -- 完了の知らせは、ここで1回だけ
      end if;
    exception when others then v_completed := false;   -- 既存の見張りが完了を止めた場合。チェックは通し、完了は見送る
    end;
  end if;
  return jsonb_build_object('ok', true, 'checked', v_checked, 'already_checked', v_already, 'checked_before', v_before, 'no_item', v_no_item,
                            'ambiguous', v_ambiguous, 'not_final', v_not_final, 'step_completed', v_completed,
                            'task_status', (select t.status from hq_tasks t where t.id = v_link.task_id),
                            'items_total', v_total, 'items_checked', (select count(*) from hq_step_checklist_items i where i.step_id = v_link.step_id and i.checked_at is not null));
end $function$;
revoke all on function public.payroll_transfer_pay_task_check__impl(uuid) from public, anon, authenticated;
grant execute on function public.payroll_transfer_pay_task_check__impl(uuid) to service_role;

create or replace function public.payroll_transfer_pay_task_check(p_batch_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $function$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;
  r := public.payroll_transfer_pay_task_check__impl(p_batch_id);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_pay_task_check', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $function$;
revoke all on function public.payroll_transfer_pay_task_check(uuid) from public, anon;
grant execute on function public.payroll_transfer_pay_task_check(uuid) to authenticated, service_role;

create or replace function public.payroll_transfer_pay_task_uncheck__impl(p_line_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $function$
declare v_uid uuid := auth.uid(); v_m payroll_transfer_paytask_checks%rowtype; v_cnt integer; v_total integer; v_done integer;
begin
  select * into v_m from payroll_transfer_paytask_checks m where m.line_id = p_line_id and m.cleared_at is null for update;
  if v_m.line_id is null then return jsonb_build_object('ok', false, 'reason', 'no_check'); end if;
  update hq_step_checklist_items i set checked_at = null, checked_by = null
   where i.id = v_m.item_id and i.checked_at is not distinct from v_m.checked_at_set and i.checked_by is not distinct from v_m.checked_by_set;   -- 付けたときのままのときだけ外す
  get diagnostics v_cnt = row_count;
  update payroll_transfer_paytask_checks m set cleared_at = now(), cleared_by = v_uid,
         cleared_reason = btrim(coalesce(p_reason, '')) || case when v_cnt = 0 then '（チェックは、付けたあとに変わっていたので外していません）' else '' end
   where m.line_id = p_line_id;
  if v_cnt = 1 then
    select count(*), count(*) filter (where i.checked_at is not null) into v_total, v_done from hq_step_checklist_items i where i.step_id = v_m.step_id;
    if v_done < v_total then update hq_task_steps s set completed_at = null, completed_by = null where s.id = v_m.step_id and s.completed_at is not null; end if;   -- そろわなくなったら、工程を未完了に戻す
    insert into hq_task_activity(task_id, actor_id, kind, detail) values (v_m.task_id, v_uid, 'comment', '振込照合の取り消しに合わせて、1 名のチェックを外しました（照合が付けたチェックだけ）');
  end if;
  return jsonb_build_object('ok', true, 'unchecked', v_cnt = 1);
end $function$;
revoke all on function public.payroll_transfer_pay_task_uncheck__impl(uuid, text) from public, anon, authenticated;
grant execute on function public.payroll_transfer_pay_task_uncheck__impl(uuid, text) to service_role;

-- 既存2つの関数に、1か所ずつ足す（上の関数を呼ぶ）
CREATE OR REPLACE FUNCTION public.payroll_transfer_paid_unmark__impl(p_line_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_uid uuid := auth.uid(); v_m payroll_transfer_paid_marks%rowtype; v_cnt integer;
begin
  if v_uid is null or public.payroll_pay_can() is not true then raise exception '権限がありません（給与の担当者としてログインしてください）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由を入力してください'; end if;
  select * into v_m from payroll_transfer_paid_marks m where m.line_id = p_line_id and m.cleared_at is null for update;
  if v_m.line_id is null then return jsonb_build_object('ok', false, 'reason', 'no_mark', 'message', 'この行には、照合が入れた印がありません'); end if;
  update payroll_journal_records j set paid_at = null, paid_by = null
   where j.id = v_m.journal_record_id and j.paid_at = v_m.paid_at_set and j.paid_by is not distinct from v_m.paid_by_set;
  get diagnostics v_cnt = row_count;
  update payroll_transfer_paid_marks m set cleared_at = now(), cleared_by = v_uid,
         cleared_reason = btrim(p_reason) || case when v_cnt = 0 then '（印は、入れたあとに変わっていたので外していません）' else '' end
   where m.line_id = p_line_id;
  begin   -- 2026-12-17: 照合が付けた「給料振込」のチェックも、同じ行について外す（照合が付けたチェックだけ。人が付けたチェックは外さない）。失敗しても、印を外す処理は止めない
    perform public.payroll_transfer_pay_task_uncheck__impl(p_line_id, p_reason);
  exception when others then null;
  end;
  return jsonb_build_object('ok', true, 'cleared_paid_mark', v_cnt = 1);
end $function$;

CREATE OR REPLACE FUNCTION public.payroll_transfer_task_check(p_batch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_task_check__impl(p_batch_id);
  begin   -- 2026-12-17: 同じ照合で確認済みの人の「給料振込」のチェックも付ける（別の本部タスク）。失敗しても、「給与振込確認」の処理は止めない
    perform public.payroll_transfer_pay_task_check(p_batch_id);
  exception when others then
    perform public.payroll_recon_log(p_batch_id, null, 'batch_status', 'completed', 'completed', 'auto', '「給料振込」のチェックの反映に失敗しました: ' || left(sqlerrm, 200), jsonb_build_object('reflect_failed', true));
  end;
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_task_check', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $function$;


do $t$
declare b uuid; step uuid; r jsonb; ln uuid; ln2 uuid; u2 uuid; item2 uuid; n int;
begin
  select id into b from payroll_transfer_batches where year_month='2026-11' and batch_kind='regular' and corporation_id=(select id from corporations where corp_code='toho');
  select step_id into step from payroll_task_links where year_month='2026-11' and kind='transfer' and corporation_id=(select id from corporations where corp_code='toho');
  insert into _t(k,v) select 'before_checked/total', count(*) filter (where checked_at is not null)||'/'||count(*) from hq_step_checklist_items where step_id=step;
  -- 人が1人だけ先にチェック済み（人が付けたチェックは触らない・外さない、の確認）
  select i.id, l.id, l.user_id into item2, ln2, u2 from payroll_transfer_batch_lines l join users u on u.id=l.user_id join hq_step_checklist_items i on i.step_id=step and replace(replace(i.title,' ',''),chr(12288),'')=replace(replace(u.name,' ',''),chr(12288),'') where l.batch_id=b order by l.user_id limit 1;
  update hq_step_checklist_items set checked_at=now(), checked_by=(select id from users where role='CEO' and is_active order by id limit 1) where id=item2;
  r := payroll_transfer_pay_task_check(b); insert into _t(k,v) values('run1', r::text);
  r := payroll_transfer_pay_task_check(b); insert into _t(k,v) values('run2', r::text);
  insert into _t(k,v) select 'task_status', status from hq_tasks where id=(select task_id from payroll_task_links where step_id=step);
  insert into _t(k,v) select 'step_completed', (completed_at is not null)::text from hq_task_steps where id=step;
  insert into _t(k,v) select 'notify_count', count(*)::text from _notify;
  insert into _t(k,v) select 'activity_comments', count(*)::text from hq_task_activity where task_id=(select task_id from payroll_task_links where step_id=step) and detail like '振込照合で確認済み%';
  insert into _t(k,v) select 'records', count(*)::text||' (うち自動 '||count(*) filter (where source='auto')||')' from payroll_transfer_paytask_checks where batch_id=b and cleared_at is null;
  -- 外す側: 自動で付けた1人を外す（paid_unmark 経由）→ その人だけ未チェック・工程は未完了・タスクは完了でなくなる。人が付けた1人は外れない
  select l.id into ln from payroll_transfer_batch_lines l join payroll_transfer_paytask_checks c on c.line_id=l.id and c.cleared_at is null where l.batch_id=b and l.id<>ln2 order by l.user_id limit 1;
  r := payroll_transfer_paid_unmark(ln, 'test'); insert into _t(k,v) values('unmark_auto_line', r::text);
  insert into _t(k,v) select 'after_unmark_checked/total', count(*) filter (where checked_at is not null)||'/'||count(*) from hq_step_checklist_items where step_id=step;
  insert into _t(k,v) select 'after_unmark_step_completed', (completed_at is not null)::text from hq_task_steps where id=step;
  insert into _t(k,v) select 'after_unmark_task_status', status from hq_tasks where id=(select task_id from payroll_task_links where step_id=step);
  r := payroll_transfer_paid_unmark(ln2, 'test'); insert into _t(k,v) values('unmark_hand_line', r::text);   -- 人が付けたチェックの行（印は照合が付けたもの）
  insert into _t(k,v) select 'hand_item_still_checked', (checked_at is not null)::text from hq_step_checklist_items where id=item2;
  -- 取り消した人を、もう一度反映すると戻る
  r := payroll_transfer_pay_task_check(b); insert into _t(k,v) values('rerun_after_unmark', r::text);
  insert into _t(k,v) select 'final_task_status', status from hq_tasks where id=(select task_id from payroll_task_links where step_id=step);
  -- 同じ名前の人が2人いる想定: チェック項目を1つ複製 → その人は付けない（ambiguous）
  update hq_step_checklist_items set checked_at=null, checked_by=null where id=(select item_id from payroll_transfer_paytask_checks where line_id=ln);
  update payroll_transfer_paytask_checks set cleared_at=now() where line_id=ln;
  insert into hq_step_checklist_items(step_id, title, sort_order) select step_id, title, sort_order from hq_step_checklist_items where id=(select item_id from payroll_transfer_paytask_checks where line_id=ln);
  r := payroll_transfer_pay_task_check(b); insert into _t(k,v) values('ambiguous_case', (r->>'checked')||'/'||(r->>'ambiguous'));
end $t$;
select k, v from _t order by n;
rollback;
