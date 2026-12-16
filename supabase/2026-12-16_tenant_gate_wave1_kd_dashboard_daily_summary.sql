-- 段階2・波1: kd_dashboard_daily_summary（経営ダッシュボードの日次）。【案・未適用】条件=自分の法人の行／法人の店舗の行／担当店舗の行／法人欄が空の行(本部・全社行)はグループ全体を見られる人(社長・本部・マスター)だけ。
-- 制限つきの鍵（RESTRICTIVE）を1本足すだけ。既存の鍵は変更しない。SELECTのみ。戻し: 2026-12-16_tenant_gate_wave1_kd_dashboard_daily_summary_ROLLBACK.sql
begin;

drop policy if exists tenant_gate_kd_dashboard_daily_summary on public.kd_dashboard_daily_summary;
create policy tenant_gate_kd_dashboard_daily_summary on public.kd_dashboard_daily_summary
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids())
         or (corporation_id is null and public.is_group_viewer()));

update public.tenant_scope_registry
   set scope = 'corp', key_kind = 'corporation_id', status = 'gate_applied', note = '波1。法人・法人の店舗・担当店舗・法人欄が空の行はグループ閲覧者のみ', updated_at = now()
 where table_name = 'kd_dashboard_daily_summary';

commit;
