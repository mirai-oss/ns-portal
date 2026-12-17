-- 戻し: 2つの既存関数を元に戻し、新しい関数と表を消す（付けたチェックは残る。画面で外すか、戻す前に unmark で外す）
begin;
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
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_task_check', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $function$;

drop function if exists public.payroll_transfer_pay_task_uncheck__impl(uuid, text);
drop function if exists public.payroll_transfer_pay_task_check(uuid);
drop function if exists public.payroll_transfer_pay_task_check__impl(uuid);
drop table if exists public.payroll_transfer_paytask_checks;
commit;
