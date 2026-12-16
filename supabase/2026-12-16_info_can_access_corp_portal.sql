-- 24番 F② 組3【下書き・未適用】: 社内情報（info）の「その会社を見られるか」の判定 info.can_access_corp に、ポータルの所属（public.my_corp_ids）を足す。
-- 変わること: ポータルの所属に無い会社は、社内情報でも見られない（今までは「社内情報の名簿にも役割の会社設定にも載っていない人」は、全部の会社が見えた）。
-- 変えないこと: 社内情報管理の画面（設定 > ユーザー別の上書き）が読み書きする info.user_corporations / info.role_corporations は、そのまま「さらに絞る」ために効く（広げる方向には使わない）。master は今まで通り全部。
-- 社内情報の会社の番号（info.corporations.id）は、ポータルの会社の public.corporations.legacy_info_id で対応づける。
-- 戻し: …_ROLLBACK.sql（元の関数そのもの）。関数の差し替えだけで、鍵（ポリシー）・表は変えない。
begin;
create or replace function info.can_access_corp(corp uuid)
 returns boolean language sql stable security definer set search_path to 'info', 'public' as $function$
  select coalesce((
    select case
      when p.is_master then true
      when not exists (select 1 from public.corporations pc where pc.legacy_info_id = corp and pc.id in (select public.my_corp_ids())) then false
      when exists (select 1 from info.user_corporations uc where uc.user_id = p.id)
        then exists (select 1 from info.user_corporations uc where uc.user_id = p.id and uc.corporation_id = corp)
      when exists (select 1 from info.role_corporations rc where rc.role_id = p.role_id)
        then exists (select 1 from info.role_corporations rc where rc.role_id = p.role_id and rc.corporation_id = corp)
      else true
    end
    from info.profiles p where p.id = auth.uid() and p.is_active
  ), false);
$function$;
commit;
