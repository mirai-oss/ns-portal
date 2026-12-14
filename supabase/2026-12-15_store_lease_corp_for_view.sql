-- 24番: 賃貸借契約法人を「画面から誰が見ても同じに」引くための小さな関数（社長決定 12/15・司令塔依頼）
-- 【下書き・未適用】本番へ入れる前に、社長のOK＋ begin; … rollback; での予行＋aclexplode確認が必要。
-- 返すのは法人IDだけ（口座・メモ・作成者などは返さない）。呼んだ人が「見てよい店舗」か「請求書の画面に入れる人」のときだけ返し、それ以外は null。
-- 今ある store_lease_corporation_on と、表 store_lease_corporation_periods の RLS は変えない。権限は authenticated だけ（PUBLIC・anon には付けない）。
begin;

create or replace function public.store_lease_corp_for_view(p_store uuid, p_date date) returns uuid
language sql stable security definer set search_path to 'public' as $$
  select p.corporation_id from public.store_lease_corporation_periods p
   where p.store_id = p_store and p.valid_from <= p_date and (p.valid_to is null or p.valid_to >= p_date)
     and ( coalesce(auth.role(), '') = 'service_role'
           or public.can_see_store(p_store)       -- 呼んだ人が見てよい店舗（店舗の今日の運営法人が自分の法人）
           or public.invoice_can_access() )       -- 請求書の画面に入れる人（マスター/CEO/本部、または請求書の許可つき）
   order by p.valid_from desc limit 1
$$;

revoke all on function public.store_lease_corp_for_view(uuid, date) from public, anon;
grant execute on function public.store_lease_corp_for_view(uuid, date) to authenticated, service_role;

commit;
