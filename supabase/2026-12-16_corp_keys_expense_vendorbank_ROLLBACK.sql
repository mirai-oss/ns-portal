begin;
drop policy if exists tenant_gate_expense_requests on public.expense_requests;
drop policy if exists tenant_gate_vendor_bank_accounts on public.vendor_bank_accounts;
update public.tenant_scope_registry set scope = 'undecided', status = 'planned', updated_at = now(), note = ''
  where table_name in ('expense_requests', 'vendor_bank_accounts');
commit;
