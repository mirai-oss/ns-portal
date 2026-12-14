begin;
drop policy if exists tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary;
create policy tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids()));
drop function if exists public.my_lease_store_ids();
commit;
