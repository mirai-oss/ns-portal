begin;
drop policy if exists tenant_gate_kd_dashboard_daily_summary on public.kd_dashboard_daily_summary;
update public.tenant_scope_registry set status = 'planned', note = null, updated_at = now() where table_name = 'kd_dashboard_daily_summary';
commit;
