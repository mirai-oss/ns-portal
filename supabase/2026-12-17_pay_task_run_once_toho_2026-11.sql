-- 【下書き・まだ流していない】11月分トーホーに、印の反映と「給料振込」チェックの反映を1回だけ流す（2026-12-17・担当D）
--   本番で毎月動く道（サーバー= service_role が backfill → payroll_transfer_task_check を呼ぶ）と同じ形で流す。記録は「自動照合」になる（人の名前では残らない）。
--   流す前の守り: バッチが完了（completed）で、明細が53行のときだけ流す。そうでなければ止める（何も変えない）。
--   触らないもの: LiveGateのバッチ・「給料振込」（LiveGate）・「給与振込確認」。
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $g$
declare b uuid; n int; st text;
begin
  select id, status into b, st from payroll_transfer_batches where year_month='2026-11' and batch_kind='regular' and corporation_id=(select id from corporations where corp_code='toho');
  select count(*) into n from payroll_transfer_batch_lines where batch_id=b;
  if b is null or st <> 'completed' or n <> 53 then raise exception '11月分トーホーのバッチの状態が想定と違うため止めます（状態=% 明細=%）', st, n; end if;
  perform payroll_transfer_paid_backfill(b);
  perform payroll_transfer_task_check(b);
end $g$;
select (select count(*) from hq_step_checklist_items i where i.step_id=(select step_id from payroll_task_links where year_month='2026-11' and kind='transfer' and corporation_id=(select id from corporations where corp_code='toho')) and i.checked_at is not null) as pay_items_checked,
       (select count(*) from payroll_journal_records j join payroll_transfer_batch_lines l on l.user_id=j.user_id and l.year_month=j.year_month where l.batch_id=(select id from payroll_transfer_batches where year_month='2026-11' and batch_kind='regular' and corporation_id=(select id from corporations where corp_code='toho')) and j.tenant_id='default' and j.paid_at is not null) as paid_marks,
       (select t.status from hq_tasks t where t.id=(select task_id from payroll_task_links where year_month='2026-11' and kind='transfer' and corporation_id=(select id from corporations where corp_code='toho'))) as pay_task_status;
commit;
