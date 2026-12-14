-- 戻し: active_corp_set を段階1の版に戻し、記録の関数と表を消す（記録も消えるので、戻す前に必要なら書き出す）
begin;
create or replace function public.active_corp_set(p_corporation_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corporation_id is null then
    if not public.is_group_viewer() then raise exception '「全グループ」は本部・社長だけが選べます'; end if;
  elsif p_corporation_id not in (select public.my_corp_ids()) then
    raise exception 'この法人は選べません';
  end if;
  insert into user_active_corp(user_id, corporation_id, updated_at) values (auth.uid(), p_corporation_id, now())
  on conflict (user_id) do update set corporation_id = excluded.corporation_id, updated_at = now();
  return public.active_corp_get();
end $$;
drop function if exists public.corp_log_event(text,uuid,text,text,jsonb);
drop table if exists public.corp_activity_log;
commit;
