-- 2026-12-08（担当C）支払方法・口座を「取引先 × 法人」と「請求書ごと」で持つ（社長依頼）
-- これまで: 取引先の口座は法人の区別が無く、ある法人の引き落とし設定が、他の法人の請求書にも効いていた。
alter table public.vendor_bank_accounts add column if not exists corporation_id uuid references public.corporations(id);   -- null=全法人共通
alter table public.invoices add column if not exists pay_override jsonb;   -- この請求書だけの支払方法（payment_method・口座など）

drop index if exists public.vba_current_per_store_uk;
-- 引き落としは、引き落とし元の口座を持つ法人にだけ効くようにする
update public.vendor_bank_accounts b set corporation_id = c.id, updated_at = now()
  from public.corporations c
 where b.payment_method = 'direct_debit' and b.corporation_id is null and b.mf_debit_tenant is not null
   and c.corp_code = case b.mf_debit_tenant when 'default' then 'toho' else b.mf_debit_tenant end;
create unique index if not exists vba_current_scope_uk on public.vendor_bank_accounts
  (vendor_id, coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(corporation_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where is_current;

-- 振込待ちへの自動追加も、請求書の法人に合う支払方法があるときだけ
create or replace function public.invoice_payment_method_ok(p_vendor_id uuid, p_store_id uuid, p_corporation_id uuid)
returns boolean language sql stable as $$
  select exists (
    select 1 from public.vendor_bank_accounts b
     where b.vendor_id = p_vendor_id and b.is_current and b.payment_method is not null
       and (b.store_id is null or b.store_id = p_store_id)
       and (b.corporation_id is null or b.corporation_id = p_corporation_id)
  )
$$;
create or replace function public.invoice_auto_queue_payment()
returns trigger language plpgsql as $$
begin
  if new.mf_journal_id is not null and (tg_op = 'INSERT' or old.mf_journal_id is null)
     and new.payment_status = 'not_ready' and new.invoice_status is distinct from 'cancelled'
     and coalesce(new.is_payroll_related, false) = false and coalesce(new.is_receivable_related, false) = false
     and coalesce(new.duplicate_suspected, false) = false and coalesce(new.bank_account_change_detected, false) = false
     and coalesce(new.journal_draft->>'kind', '') <> 'sales_deposit'
     and ((new.pay_override->>'payment_method') is not null
       or (new.vendor_id is not null and public.invoice_payment_method_ok(new.vendor_id, new.store_id, new.corporation_id))) then
    new.payment_status := 'wait';
  end if;
  return new;
end $$;
