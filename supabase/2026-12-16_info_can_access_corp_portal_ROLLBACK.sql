-- 戻し: 変更前（12/16 本番）の info.can_access_corp
begin;
create or replace function info.can_access_corp(corp uuid)
 returns boolean language sql stable security definer set search_path to 'info', 'public' as $function$
  select coalesce((
    select case
      when p.is_master then true
      when exists (select 1 from user_corporations uc where uc.user_id = p.id)
        then exists (select 1 from user_corporations uc where uc.user_id = p.id and uc.corporation_id = corp)
      when exists (select 1 from role_corporations rc where rc.role_id = p.role_id)
        then exists (select 1 from role_corporations rc where rc.role_id = p.role_id and rc.corporation_id = corp)
      else true
    end
    from profiles p where p.id = auth.uid() and p.is_active
  ), false);
$function$;
commit;
