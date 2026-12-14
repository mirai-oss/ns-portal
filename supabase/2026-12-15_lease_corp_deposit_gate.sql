-- 入金の月次集計(kd_deposit_monthly_summary)の鍵に「賃貸借契約法人の店舗」を足す（社長決定: 入金は賃貸借法人と運営法人の両方が見える）。
-- 追加のみ: 関数 my_lease_store_ids() を作り、既存の制限つきの鍵に OR で1句足す。人件費・日報など他の表は変えない。
-- あわせて store_lease_corporation_periods を登録表に載せる。戻し: ..._ROLLBACK.sql
begin;

create or replace function public.my_lease_store_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select l.store_id from store_lease_corporation_periods l
   where l.corporation_id in (select public.my_corp_ids())
     and l.valid_from <= (now() at time zone 'Asia/Tokyo')::date
     and (l.valid_to is null or l.valid_to >= (now() at time zone 'Asia/Tokyo')::date)
$$;
revoke all on function public.my_lease_store_ids() from public, anon;
grant execute on function public.my_lease_store_ids() to authenticated, service_role;

drop policy if exists tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary;
create policy tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids())
         or store_id in (select public.my_lease_store_ids()));

update public.tenant_scope_registry
   set scope = 'corp', note = '賃貸借契約法人の期間表（波1の基準）。入金系の鍵が参照（my_lease_store_ids）', updated_at = now()
 where table_name = 'store_lease_corporation_periods';
insert into public.tenant_scope_registry(table_name, scope, key_kind, wave, status, note)
select 'store_lease_corporation_periods', 'corp', 'corporation_id', 1, 'planned', '賃貸借契約法人の期間表（波1の基準）。入金系の鍵が参照（my_lease_store_ids）'
 where not exists (select 1 from public.tenant_scope_registry where table_name = 'store_lease_corporation_periods');

commit;
