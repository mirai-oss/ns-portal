-- 戻し: 制限つきの鍵を外す（1行）。関数 my_assigned_store_ids は他の表でも使うので残す。
begin;
drop policy if exists tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary;
update public.tenant_scope_registry set status = 'planned', note = null, updated_at = now() where table_name = 'kd_deposit_monthly_summary';
commit;
