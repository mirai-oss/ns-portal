-- 戻し: 制限つきの鍵を外す（1行）。
begin;
drop policy if exists tenant_gate_kd_ad_monthly on public.kd_ad_monthly;
update public.tenant_scope_registry set status = 'planned', note = null, updated_at = now() where table_name = 'kd_ad_monthly';
commit;
