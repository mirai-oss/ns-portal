begin;
drop policy if exists tenant_gate_kd_home_kpi_snapshot on public.kd_home_kpi_snapshot;
update public.tenant_scope_registry set status = 'planned', note = null, updated_at = now() where table_name = 'kd_home_kpi_snapshot';
commit;
