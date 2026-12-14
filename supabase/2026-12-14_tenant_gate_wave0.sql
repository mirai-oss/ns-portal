-- 段階2・波0（準備・足すだけ・動作変化なし）: 店舗/人の判定関数2つ＋表の分類の登録表。
-- 設計書: docs/設計書_段階2_法人ごとの鍵への切り替え_2026-12-14.md ／ 戻し: 2026-12-14_tenant_gate_wave0_ROLLBACK.sql
-- ここでは既存の鍵（RLS）には一切触らない。制限つきの鍵（RESTRICTIVE）は波1以降に、表ごとの承認で足す。
begin;

-- 今日、自分が見てよい店舗（店舗→今日の法人→自分の法人）
create or replace function public.my_store_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select s.id from stores s where public.store_corp_today(s.id) in (select public.my_corp_ids())
$$;

-- 今日、自分と同じ法人に所属している人（自分を含む）
create or replace function public.my_user_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select auth.uid() where auth.uid() is not null
  union
  select uc.user_id from user_corporations uc
  where uc.corporation_id in (select public.my_corp_ids())
    and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)
$$;

revoke all on function public.my_store_ids(), public.my_user_ids() from public, anon;
grant execute on function public.my_store_ids(), public.my_user_ids() to authenticated, service_role;

-- 全表の分類の登録表（corp=法人ごとに厳密／tenant=グループ内で共有／global=製品共通／self=本人だけ／undecided=未決）
create table if not exists public.tenant_scope_registry (
  table_name text primary key,
  scope      text not null default 'undecided' check (scope in ('corp','tenant','global','self','undecided')),
  key_kind   text not null check (key_kind in ('corporation_id','store_id','user_id','none')),
  wave       int,
  status     text not null default 'planned' check (status in ('planned','shadow_tested','gate_applied','excluded')),
  note       text,
  updated_at timestamptz not null default now()
);
alter table public.tenant_scope_registry enable row level security;
revoke all on public.tenant_scope_registry from anon, authenticated;
grant all on public.tenant_scope_registry to service_role;

-- 初期の登録: 持っている鍵の列で key_kind と波を決める（scope は製品共通だけ先に global、他は未決）
insert into public.tenant_scope_registry (table_name, scope, key_kind, wave)
select c.relname,
  case when c.relname ~ '^(ck_|ai_|api_|ui_automation|ns_rt_|ds_sessions|lark_log|kd_perf|kd_sync_runs|kd_source_flags|import_run|monitor_|google_review_fetch_runs)' or c.relname = 'translations' then 'global' else 'undecided' end,
  k.kind,
  case when c.relname ~ '^(ck_|ai_|api_|ui_automation|ns_rt_|ds_sessions|lark_log|kd_perf|kd_sync_runs|kd_source_flags|import_run|monitor_|google_review_fetch_runs)' or c.relname = 'translations' then null
       when k.kind = 'corporation_id' then 1 when k.kind = 'store_id' then 2 when k.kind = 'user_id' then 3 else 4 end
from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public' and c.relkind = 'r'
cross join lateral (select case
    when exists (select 1 from information_schema.columns x where x.table_schema='public' and x.table_name=c.relname and x.column_name='corporation_id') then 'corporation_id'
    when exists (select 1 from information_schema.columns x where x.table_schema='public' and x.table_name=c.relname and x.column_name='store_id') then 'store_id'
    when exists (select 1 from information_schema.columns x where x.table_schema='public' and x.table_name=c.relname and x.column_name='user_id') then 'user_id'
    else 'none' end as kind) k
on conflict (table_name) do nothing;

-- 登録漏れ（作ったのに分類していない表）を返す。毎朝の差分チェックに足す予定
create or replace function public.tenant_scope_unregistered() returns setof text
language sql stable security definer set search_path = public as $$
  select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public' and c.relkind = 'r'
  where not exists (select 1 from tenant_scope_registry r where r.table_name = c.relname)
$$;
revoke all on function public.tenant_scope_unregistered() from public, anon, authenticated;
grant execute on function public.tenant_scope_unregistered() to service_role;

commit;
