-- 戻し方: 入金管理の合図もアルバイトを含む社内の全役職が受け取れる形（internal_only 適用直後）に戻す
create or replace function public.ns_rt_receive_allowed(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case
    when auth.uid() is null then false
    when exists (
      select 1 from public.users u
       where u.id = auth.uid() and u.is_active
         and (u.is_master or u.role in ('CEO','HQ','TEAM','TENCHO','SHAIN','AL'))
    ) then true
    else false
  end;
$$;
