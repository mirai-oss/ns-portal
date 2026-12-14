begin;
create temp table res(k text, v bigint);
grant all on res to authenticated;
create temp table users_ids as select id, role from users where coalesce(is_active,true);
grant all on users_ids to authenticated;
do $$ declare r record; n bigint; begin
 for r in select * from users_ids loop
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated; select count(*) into n from kd_deposit_monthly_summary; reset role;
  insert into res values ('before_'||r.id::text, n);
 end loop; end $$;
-- 入金の月次集計(kd_deposit_monthly_summary)の鍵に「賃貸借契約法人の店舗」を足す（社長決定: 入金は賃貸借法人と運営法人の両方が見える）。
-- 追加のみ: 関数 my_lease_store_ids() を作り、既存の制限つきの鍵に OR で1句足す。人件費・日報など他の表は変えない。
-- あわせて store_lease_corporation_periods を登録表に載せる。戻し: ..._ROLLBACK.sql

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


do $$ declare r record; n bigint; begin
 for r in select * from users_ids loop
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated; select count(*) into n from kd_deposit_monthly_summary; reset role;
  insert into res values ('after_'||r.id::text, n);
 end loop; end $$;
select u.role, count(*) people, count(*) filter (where a.v <> b.v) changed, coalesce(sum(a.v-b.v) filter (where a.v<>b.v),0) added_rows, coalesce(sum(b.v),0) rows_before, coalesce(sum(a.v),0) rows_after
 from users_ids u join res b on b.k='before_'||u.id::text join res a on a.k='after_'||u.id::text group by 1 order by 1;
rollback;
