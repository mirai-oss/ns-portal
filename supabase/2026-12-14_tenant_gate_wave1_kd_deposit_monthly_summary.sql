-- 段階2・波1の最初の1表: kd_deposit_monthly_summary（入金の月次集計・経営ダッシュボードの集計）。
-- 条件: 「自分の法人の行」「自分の法人の店舗の行（売上の法人が別でも）」「自分の担当店舗の行」だけ見える（担当店舗なら法人が違っても見られる＝社長決定 12/14）。
-- 制限つきの鍵（RESTRICTIVE）を1本足すだけ。既存の鍵は変更しない。対象は SELECT のみ（書き込みは管理者の鍵で動く集計処理）。
-- 戻し: 2026-12-14_tenant_gate_wave1_kd_deposit_monthly_summary_ROLLBACK.sql
begin;

-- 自分の担当店舗（本人の所属店舗＋チームの担当店舗）
create or replace function public.my_assigned_store_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select us.store_id from user_stores us where us.user_id = auth.uid()
  union
  select ts.store_id from team_stores ts join users u on u.team_id = ts.team_id where u.id = auth.uid()
$$;
revoke all on function public.my_assigned_store_ids() from public, anon;
grant execute on function public.my_assigned_store_ids() to authenticated, service_role;

drop policy if exists tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary;
create policy tenant_gate_kd_deposit_monthly_summary on public.kd_deposit_monthly_summary
  as restrictive for select to authenticated
  using (corporation_id in (select public.my_corp_ids())
         or store_id in (select public.my_store_ids())
         or store_id in (select public.my_assigned_store_ids()));

update public.tenant_scope_registry
   set scope = 'corp', status = 'gate_applied', note = '波1・1表目。条件=自分の法人の行・自分の法人の店舗の行・自分の担当店舗の行', updated_at = now()
 where table_name = 'kd_deposit_monthly_summary';

commit;
