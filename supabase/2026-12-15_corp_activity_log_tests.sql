-- テスト（本番上で取引内・最後に全部取り消し）
begin;
-- 法人の切り替えと処理の記録（社長決定 12/15・今日から残す）。追加のみ。画面は変わらない。

create table if not exists public.corp_activity_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  user_id uuid references public.users(id) on delete set null,
  action text not null,                       -- 'switch'（法人の切り替え）／'process'（処理の実行）など
  corporation_id uuid references public.corporations(id),   -- null = 全グループ
  target text,                                -- 処理した対象の種類（例: invoice / payroll_finalize）
  target_id text,                             -- 対象の行のID（個人名・金額は入れない）
  detail jsonb not null default '{}'::jsonb   -- 補足（件数など。個人名・口座・金額は入れない）
);
create index if not exists corp_activity_log_corp_at_idx on public.corp_activity_log (corporation_id, at desc);
create index if not exists corp_activity_log_user_at_idx on public.corp_activity_log (user_id, at desc);
alter table public.corp_activity_log enable row level security;
drop policy if exists corp_activity_log_group_select on public.corp_activity_log;
create policy corp_activity_log_group_select on public.corp_activity_log for select to authenticated
  using (public.is_group_viewer() and (corporation_id is null or corporation_id in (select public.my_corp_ids())));
-- 書き込みは関数 corp_log_event（security definer）だけ。更新・削除の鍵は作らない（記録は消せない）。

create or replace function public.corp_log_event(p_action text, p_corporation_id uuid, p_target text default null, p_target_id text default null, p_detail jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corporation_id is not null and p_corporation_id not in (select public.my_corp_ids()) then
    raise exception 'この法人は記録できません';
  end if;
  insert into corp_activity_log(user_id, action, corporation_id, target, target_id, detail)
  values (auth.uid(), p_action, p_corporation_id, p_target, p_target_id, coalesce(p_detail,'{}'::jsonb));
end $$;
revoke all on function public.corp_log_event(text,uuid,text,text,jsonb) from public, anon;
grant execute on function public.corp_log_event(text,uuid,text,text,jsonb) to authenticated, service_role;

-- 法人の切り替えは、自動で記録する（active_corp_set に1行足すだけ）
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
  insert into corp_activity_log(user_id, action, corporation_id) values (auth.uid(), 'switch', p_corporation_id);
  return public.active_corp_get();
end $$;


create temp table res(k text, v text);
grant all on res to authenticated;
do $$
declare r record; n bigint; c uuid;
begin
  select id into r from users where role='CEO' and coalesce(is_active,true) limit 1;
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated;
  perform public.active_corp_set((select corporation_id from public.my_switchable_corps() limit 1));
  perform public.active_corp_set(null);
  perform public.corp_log_event('process', (select corporation_id from public.my_switchable_corps() limit 1), 'test', 'x', '{"n":1}');
  select count(*) into n from corp_activity_log; insert into res values ('ceo_sees_log_rows', n::text);
  select count(*) into n from corp_activity_log where action='switch'; insert into res values ('switch_rows', n::text);
  begin delete from corp_activity_log; get diagnostics n = row_count; insert into res values ('ceo_delete_rows', n::text); exception when others then insert into res values ('ceo_delete_rows','error'); end;
  begin update corp_activity_log set action='x'; get diagnostics n = row_count; insert into res values ('ceo_update_rows', n::text); exception when others then insert into res values ('ceo_update_rows','error'); end;
  reset role;
  select u.id into r from users u where u.role='AL' and coalesce(u.is_active,true) and exists (select 1 from user_corporations uc where uc.user_id=u.id) limit 1;
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated;
  select count(*) into n from corp_activity_log; insert into res values ('al_sees_log_rows', n::text);
  begin perform public.corp_log_event('process', (select c.id from corporations c where c.id not in (select public.my_corp_ids()) limit 1)); insert into res values ('al_log_other_corp','NOT_BLOCKED'); exception when others then insert into res values ('al_log_other_corp','blocked'); end;
  begin insert into corp_activity_log(action) values ('x'); insert into res values ('al_direct_insert','NOT_BLOCKED'); exception when others then insert into res values ('al_direct_insert','blocked'); end;
  reset role;
  insert into res values ('anon_can_exec_log', has_function_privilege('anon','public.corp_log_event(text,uuid,text,text,jsonb)','execute')::text);
end $$;
select k, v from res order by k;
rollback;
