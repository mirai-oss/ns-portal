-- 法人の切り替えと処理の記録（社長決定 12/15・今日から残す）。追加のみ。画面は変わらない。
begin;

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

commit;
