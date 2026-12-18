-- 【下書き・本番未適用】本部の法人（トーホー）を外して元（法人なし）に戻す。
begin;
do $g$ begin
  if not exists (select 1 from public.stores s join public.corporations c on c.id = s.corporation_id where s.id = '7750652c-6766-4246-9855-a20fe97c0c37' and c.name = 'トーホー') then
    raise exception '戻す対象が見つかりません（本部にトーホーが付いていません。すでに戻っている可能性）'; end if;
  if (select count(*) from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') <> 1 then
    raise exception '戻せません: 本部の法人の期間が1つではありません（手で付けた期間がないか確認してください）'; end if;
end $g$;
delete from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and note = '本部をトーホー本社として使う（2026-12-18・社長決定）';
update public.stores set corporation_id = null where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq';
do $g$ begin
  if exists (select 1 from public.stores where id = '7750652c-6766-4246-9855-a20fe97c0c37' and corporation_id is not null) then raise exception '戻しの結果が違います: 本部の法人が空に戻っていません'; end if;
  if exists (select 1 from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') then raise exception '戻しの結果が違います: 本部の法人の期間が残っています'; end if;
end $g$;
commit;
