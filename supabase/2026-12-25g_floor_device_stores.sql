-- 店の端末（iPad）で見られるお店（2026-12-25 社長の依頼）
-- チーム長・本部・社長が登録した端末は、その人が管理するお店をプルダウンで切り替えられる。店長が登録した端末は、今までどおり1店だけ
-- どのお店かは持たない（使うたびに、登録した人の今の担当から決める）。戻し: 2026-12-25g_floor_device_stores_rollback.sql（先に floor-api を前の版に戻す）
begin;
alter table public.flr_devices add column if not exists all_stores boolean not null default false;
comment on column public.flr_devices.all_stores is '登録した人（created_by）が管理するお店を全部見られる。登録した人がチーム長より下になったら、store_id の1店だけに戻る';
update public.flr_devices d set all_stores = true from public.users u
 where u.id = d.created_by and d.revoked_at is null and (u.is_master or u.role in ('TEAM','HQ','CEO')) and not d.all_stores;

-- この画面だけ、会社のお店（location_type = 'store'）を全部見られるチーム長。担当店（team_stores・user_stores）は承認やお知らせの宛先にも使うので増やさない
create table if not exists public.flr_viewers (
  user_id uuid not null references public.users(id) on delete cascade,
  corporation_id uuid not null references public.corporations(id),
  created_at timestamptz not null default now(),
  primary key (user_id, corporation_id)
);
alter table public.flr_viewers enable row level security;
revoke all on public.flr_viewers from anon, authenticated;
grant select, insert, update, delete on public.flr_viewers to service_role;
insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
values ('flr_viewers', 'corp', 'none', 'excluded', '現場の画面。service_role だけが読み書き。見える店の判定は Edge Function floor-api')
on conflict (table_name) do nothing;
commit;
