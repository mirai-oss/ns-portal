-- 売上ダッシュボードで FL評価の札を出すための「読み取り専用」の窓口（2026-12-16 社長指示「全員の画面で公開」）。
-- 返すのは FL比率の3境界値だけ。自分が見られる店の分だけ（CEO/本部/チーム長/マスター=全店、ほかは所属店）。
-- 表の権限・編集用の関数（マスター限定）は変えない。【rollback】drop function public.fl_thresholds_view(text);
create or replace function public.fl_thresholds_view(p_ym text) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'store_name', s.name,
           'aliases', coalesce((select jsonb_agg(a.alias) from public.store_aliases a where a.store_id = s.id and a.kind = 'name'), '[]'::jsonb),
           'excellent_max', t.excellent_max, 'normal_max', t.normal_max, 'warn_max', t.warn_max)), '[]'::jsonb)
    from public.fl_rating_thresholds t
    join public.stores s on s.id = t.store_id
   where t.year_month = p_ym and t.metric = 'fl'
     and exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (
           u.is_master or u.role in ('CEO', 'HQ', 'TEAM')
           or exists (select 1 from public.user_stores us where us.user_id = u.id and us.store_id = t.store_id)))
$$;

revoke all on function public.fl_thresholds_view(text) from public, anon;
grant execute on function public.fl_thresholds_view(text) to authenticated;
