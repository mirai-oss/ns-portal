-- テスト＝影の比較（本番DB上で取引内・最後に全部取り消し）。鍵なし/鍵ありで、在職全員の見える行（件数と中身の指紋）を比べる
begin;
-- 段階2・波1の最初の1表: kd_deposit_monthly_summary（入金の月次集計・経営ダッシュボードの集計）。
-- 条件: 「自分の法人の行」「自分の法人の店舗の行（売上の法人が別でも）」「自分の担当店舗の行」だけ見える（担当店舗なら法人が違っても見られる＝社長決定 12/14）。
-- 制限つきの鍵（RESTRICTIVE）を1本足すだけ。既存の鍵は変更しない。対象は SELECT のみ（書き込みは管理者の鍵で動く集計処理）。
-- 戻し: 2026-12-14_tenant_gate_wave1_kd_deposit_monthly_summary_ROLLBACK.sql

-- 自分の担当店舗（本人の所属店舗＋チームの担当店舗）
create or replace function public.my_assigned_store_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select us.store_id from user_stores us where us.user_id = auth.uid()
  union
  select ts.store_id from team_stores ts join users u on u.team_id = ts.team_id where u.id = auth.uid()
$$;
revoke all on function public.my_assigned_store_ids() from public, anon;
grant execute on function public.my_assigned_store_ids() to authenticated, service_role;


create temp table shadow(uid uuid, role text, before_n bigint, after_n bigint, before_ids text, after_ids text);
grant all on shadow to authenticated;
do $$
declare r record; n bigint; ids text;
begin
  for r in select u.id, u.role from public.users u where coalesce(u.is_active,true) loop
    perform set_config('request.jwt.claim.sub', r.id::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
    set local role authenticated;
    select count(*), coalesce(md5(string_agg(id::text, ',' order by id::text)),'') into n, ids from public.kd_deposit_monthly_summary;
    reset role;
    insert into shadow values (r.id, r.role, n, null, ids, null);
  end loop;
end $$;
drop policy if exists tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary;
create policy tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids()));

update public.tenant_scope_registry
   set scope = 'corp', status = 'gate_applied', note = '波1・1表目。条件=自分の法人の行・自分の法人の店舗の行・自分の担当店舗の行', updated_at = now()
 where table_name = 'kd_deposit_monthly_summary';


do $$
declare r record; n bigint; ids text;
begin
  for r in select uid from shadow loop
    perform set_config('request.jwt.claim.sub', r.uid::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', r.uid, 'role','authenticated')::text, true);
    set local role authenticated;
    select count(*), coalesce(md5(string_agg(id::text, ',' order by id::text)),'') into n, ids from public.kd_deposit_monthly_summary;
    reset role;
    update shadow set after_n = n, after_ids = ids where uid = r.uid;
  end loop;
end $$;
create temp table res(k text, v text);
insert into res select 'people', count(*)::text from shadow;
insert into res select 'people_with_row_count_diff', count(*)::text from shadow where before_n <> after_n;
insert into res select 'people_with_different_rows', count(*)::text from shadow where before_ids <> after_ids;
insert into res select 'rows_before_total', sum(before_n)::text from shadow;
insert into res select 'rows_after_total', sum(after_n)::text from shadow;
insert into res select 'registry_status', status from tenant_scope_registry where table_name='kd_deposit_monthly_summary';
insert into res select 'service_role_still_sees_all', (select count(*) from kd_deposit_monthly_summary)::text;
select k, v from res order by k;

rollback;
