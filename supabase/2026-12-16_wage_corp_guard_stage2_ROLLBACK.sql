-- 第2段階の戻し（取り消し）: 見張りを消し、_core を元の名前に戻し、実行権を適用前の控えのとおりに戻す。前と同じでなければ全体を取り消す
begin;

-- 戻し 0. 控えがなければ戻せない（適用していない）
do $$ begin
  if to_regclass('public.corp_stage2_snapshot') is null then raise exception '適用の控えがありません（第2段階は適用されていません）。何も変えていません'; end if;
end $$;

-- 戻し 1. 見張りと新しい窓口を消し、_core を元の名前に戻す
drop function if exists public.hr_approval_act_c(uuid, uuid, text, text, uuid, jsonb);
drop function if exists public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean);
drop function if exists public.onboarding_wage_decide(uuid, boolean, text, uuid, text);
drop function if exists public.hr_approval_act(uuid, text, text, uuid, jsonb);
drop function if exists public.review_profile_change_request(uuid, boolean, text);
alter function public.onboarding_wage_submit_core(uuid, jsonb, uuid, text, boolean) rename to onboarding_wage_submit;
alter function public.onboarding_wage_decide_core(uuid, boolean, text, uuid, text) rename to onboarding_wage_decide;
alter function public.hr_approval_act_core(uuid, text, text, uuid, jsonb) rename to hr_approval_act;
alter function public.review_profile_change_request_core(uuid, boolean, text) rename to review_profile_change_request;

-- 戻し 2. 実行権を控えのとおりに戻し、中身の指紋・実行権が前と同じかを確かめる（違えば全体を取り消す）
do $$
declare r record; rl text; v_md5 text; v_acl text[];
begin
  for r in select s.fn, s.args, s.acl_roles, s.src_md5 from public.corp_stage2_snapshot s loop
    execute format('revoke all on function public.%I(%s) from public, anon, authenticated, service_role', r.fn, r.args);
    foreach rl in array r.acl_roles loop
      continue when rl in ('public', 'anon');   -- 控えには PUBLIC・anon も残っているが、開け直さない（意図した変更）
      execute format('grant execute on function public.%I(%s) to %s', r.fn, r.args, rl);
    end loop;
    select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure(format('public.%I(%s)', r.fn, r.args));
    if v_md5 is distinct from r.src_md5 then raise exception '% の中身が前と違います。戻しを取り消します', r.fn; end if;
    execute 'select coalesce(' || '(select array_agg(g order by g) from (select distinct case when a.grantee = 0 then ''public'' else r.rolname::text end as g from aclexplode(coalesce((select p2.proacl from pg_proc p2 where p2.oid = $1), acldefault(''f'', (select p3.proowner from pg_proc p3 where p3.oid = $1)))) a left join pg_roles r on r.oid = a.grantee where a.privilege_type = ''EXECUTE'') s where g in (''authenticated'',''service_role''))' || ', ''{}'')' into v_acl using to_regprocedure(format('public.%I(%s)', r.fn, r.args));
    if v_acl is distinct from array(select x from unnest(r.acl_roles) x where x in ('authenticated', 'service_role') order by x) then raise exception '% の実行権が前と違います（PUBLIC・anon を除く）。戻しを取り消します', r.fn; end if;
  end loop;
end $$;
comment on function public.onboarding_wage_submit(uuid, jsonb, uuid, text, boolean) is null;
comment on function public.onboarding_wage_decide(uuid, boolean, text, uuid, text) is null;
comment on function public.hr_approval_act(uuid, text, text, uuid, jsonb) is null;
comment on function public.review_profile_change_request(uuid, boolean, text) is null;

-- 戻し 3. 内部の関数と控えの表を消す
drop function if exists public.corp_approval_target(uuid);
drop function if exists public.corp_rows_target(jsonb, text);
drop function if exists public.corp_guard_actor(uuid, uuid);
drop table public.corp_stage2_snapshot;

commit;
