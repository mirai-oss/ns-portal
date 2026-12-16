-- 段階2・波1の次の1表: kd_deposit_daily（入金の日次集計・経営ダッシュボードの入金画面）。月次(kd_deposit_monthly_summary)と同じ条件。
-- 条件: 自分の法人の行／自分の法人の店舗の行／自分の担当店舗の行／賃貸借契約法人が自分の法人の店舗の行（入金は賃貸借法人と運営法人の両方が見える＝社長決定）。
-- 制限つきの鍵（RESTRICTIVE）を1本足すだけ。既存の鍵は変更しない。対象は SELECT のみ。関数 my_assigned_store_ids / my_lease_store_ids は適用済みのものを使う。
-- 戻し: 2026-12-16_tenant_gate_wave1_kd_deposit_daily_ROLLBACK.sql
begin;

drop policy if exists tenant_gate_kd_deposit_daily on public.kd_deposit_daily;
create policy tenant_gate_kd_deposit_daily on public.kd_deposit_daily
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids())
         or store_id in (select public.my_lease_store_ids()));

update public.tenant_scope_registry
   set scope = 'corp', key_kind = 'corporation_id', status = 'gate_applied', note = '波1・3表目。月次と同じ条件（法人・法人の店舗・担当店舗・賃貸借法人の店舗）', updated_at = now()
 where table_name = 'kd_deposit_daily';

commit;
