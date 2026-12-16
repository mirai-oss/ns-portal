-- 段階2・波1: kd_reservation_daily_summary（予約の日次集計）。条件=自分の法人の行／自分の法人の店舗の行／自分の担当店舗の行（媒体費の月次と同じ）。
-- 制限つきの鍵（RESTRICTIVE）を1本足すだけ。既存の鍵は変更しない。対象は SELECT のみ。
-- 戻し: 2026-12-16_tenant_gate_wave1_kd_reservation_daily_summary_ROLLBACK.sql
begin;

drop policy if exists tenant_gate_kd_reservation_daily_summary on public.kd_reservation_daily_summary;
create policy tenant_gate_kd_reservation_daily_summary on public.kd_reservation_daily_summary
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids()));

update public.tenant_scope_registry
   set scope = 'corp', key_kind = 'corporation_id', status = 'gate_applied', note = '波1。法人・法人の店舗・担当店舗', updated_at = now()
 where table_name = 'kd_reservation_daily_summary';

commit;
