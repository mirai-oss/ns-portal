-- 本部タスクの関数3つを、ログインしていない人から呼べないようにする（中身は変えない）
-- 戻し: grant execute on function（上の3つ） to public;
begin;
revoke execute on function public.hq_create_exception_task(text,text,text,uuid,uuid,date,uuid[],text,text,text), public.hq_resolve_exception_task(uuid,uuid,text,text), public.hq_create_offboarding_task(uuid,text,text,boolean,date,date,date) from public, anon;
grant execute on function public.hq_create_exception_task(text,text,text,uuid,uuid,date,uuid[],text,text,text), public.hq_resolve_exception_task(uuid,uuid,text,text), public.hq_create_offboarding_task(uuid,text,text,boolean,date,date,date) to authenticated, service_role;
do $c$ declare f text; begin
  foreach f in array array['public.hq_create_exception_task(text,text,text,uuid,uuid,date,uuid[],text,text,text)','public.hq_resolve_exception_task(uuid,uuid,text,text)','public.hq_create_offboarding_task(uuid,text,text,boolean,date,date,date)'] loop
    if has_function_privilege('anon',f,'execute') then raise exception 'NG anonが残る %',f; end if;
    if exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=f::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE') then raise exception 'NG PUBLICが残る %',f; end if;
    if not has_function_privilege('authenticated',f,'execute') or not has_function_privilege('service_role',f,'execute') then raise exception 'NG 使う人まで閉じた %',f; end if;
  end loop;
end $c$;
commit;
