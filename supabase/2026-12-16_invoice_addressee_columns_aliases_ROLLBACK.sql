begin;
delete from public.corporation_aliases where source='invoice-addressee-2026-12-16';
alter table public.invoices drop column if exists addressee_company, drop column if exists corp_source, drop column if exists corp_needs_review;
commit;
