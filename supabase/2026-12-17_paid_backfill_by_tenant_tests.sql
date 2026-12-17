-- 取り消し前提の試験（最後に rollback。何も残らない）。社長の権限で入れ替えて流す
begin;
select set_config('request.jwt.claims', json_build_object('sub',(select id from users where role='CEO' and is_active order by id limit 1),'role','authenticated')::text, true);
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

create temp table _t(k text, v text) on commit drop;
do $t$
declare b uuid; r jsonb; ln uuid; u uuid; n1 int; n2 int; n3 int;
begin
  select id into b from payroll_transfer_batches where year_month='2026-11' and batch_kind='regular' and corporation_id=(select id from corporations where corp_code='toho');
  insert into _t values('helper', payroll_corp_tenant((select id from corporations where corp_code='toho'))||'/'||payroll_corp_tenant((select id from corporations where corp_code='livegate'))||'/'||coalesce(payroll_corp_tenant(gen_random_uuid()),'null'));
  insert into _t select 'before_paid_in_batch', count(*)::text from payroll_journal_records j join payroll_transfer_batch_lines l on l.user_id=j.user_id and l.year_month=j.year_month where l.batch_id=b and j.tenant_id='default' and j.paid_at is not null;
  r := payroll_transfer_paid_backfill(b); insert into _t values('run1', r::text);
  r := payroll_transfer_paid_backfill(b); insert into _t values('run2', r::text);
  select l.user_id, l.id into u, ln from payroll_transfer_batch_lines l where l.batch_id=b and exists (select 1 from payroll_journal_records j where j.user_id=l.user_id and j.year_month='2026-11' and j.tenant_id='livegate');
  insert into _t select 'kenmu_toho_paid', (j.paid_at is not null)::text from payroll_journal_records j where j.user_id=u and j.year_month='2026-11' and j.tenant_id='default';
  insert into _t select 'kenmu_lg_paid', (j.paid_at is not null)::text from payroll_journal_records j where j.user_id=u and j.year_month='2026-11' and j.tenant_id='livegate';
  insert into _t select 'after_paid_in_batch', count(*)::text from payroll_journal_records j join payroll_transfer_batch_lines l on l.user_id=j.user_id and l.year_month=j.year_month where l.batch_id=b and j.tenant_id='default' and j.paid_at is not null;
  insert into _t select 'marks_for_kenmu', count(*)::text from payroll_transfer_paid_marks where line_id=ln and cleared_at is null;
  r := payroll_transfer_paid_unmark(ln, 'test'); insert into _t values('unmark', r::text);
  insert into _t select 'kenmu_toho_paid_after_unmark', (j.paid_at is not null)::text from payroll_journal_records j where j.user_id=u and j.year_month='2026-11' and j.tenant_id='default';
  insert into _t select 'kenmu_lg_paid_after_unmark', (j.paid_at is not null)::text from payroll_journal_records j where j.user_id=u and j.year_month='2026-11' and j.tenant_id='livegate';
  insert into _t select 'others_paid_after_unmark', count(*)::text from payroll_journal_records j join payroll_transfer_batch_lines l on l.user_id=j.user_id and l.year_month=j.year_month where l.batch_id=b and j.tenant_id='default' and j.paid_at is not null;
end $t$;
select k, v from _t;
rollback;
