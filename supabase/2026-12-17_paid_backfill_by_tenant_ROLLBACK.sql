-- 戻し: 元の payroll_transfer_paid_backfill__impl に戻し、補助の関数を消す（印はそのまま）
begin;
CREATE OR REPLACE FUNCTION public.payroll_transfer_paid_backfill__impl(p_batch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid(); v_b payroll_transfer_batches%rowtype; v_l record; v_n integer; v_j payroll_journal_records%rowtype;
  v_at timestamptz; v_by uuid;
  v_marked integer := 0; v_already integer := 0; v_no_journal integer := 0; v_multi integer := 0; v_done_before integer := 0; v_not_final integer := 0;
begin
  if not (public.payroll_recon_is_service() or (v_uid is not null and public.payroll_pay_can() is true)) then raise exception '権限がありません（給与の担当者としてログインしてください）'; end if;   -- 2026-12-08: 自動の反映（service_role）も通す
  select * into v_b from payroll_transfer_batches b where b.id = p_batch_id;
  if v_b.id is null then raise exception 'バッチが見つかりません'; end if;
  perform pg_advisory_xact_lock(hashtext('payroll_transfer_paid_backfill:' || p_batch_id::text));

  for v_l in select l.id, l.user_id, l.year_month, l.line_status from payroll_transfer_batch_lines l where l.batch_id = p_batch_id order by l.user_id loop
    if v_l.line_status not in ('completed', 'manual_confirmed') then v_not_final := v_not_final + 1; continue; end if;   -- 完了でない行は触らない
    if exists (select 1 from payroll_transfer_paid_marks m where m.line_id = v_l.id and m.cleared_at is null) then v_done_before := v_done_before + 1; continue; end if;
    select count(*) into v_n from payroll_journal_records j where j.user_id = v_l.user_id and j.year_month = v_l.year_month;
    if v_n = 0 then v_no_journal := v_no_journal + 1; continue; end if;       -- 仕訳の行が無い人は触らない
    if v_n > 1 then v_multi := v_multi + 1; continue; end if;                 -- その月に仕訳の行が 2 つ以上ある人は、どれか決められないので触らない
    select * into v_j from payroll_journal_records j where j.user_id = v_l.user_id and j.year_month = v_l.year_month for update;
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
drop function if exists public.payroll_corp_tenant(uuid);
commit;
