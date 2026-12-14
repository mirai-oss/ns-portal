-- Googleカレンダー連携: 「この人は、私のカレンダーに予定を追加できる」の許可（担当F・2026-12-14）
-- 予定の持ち主（社長など）が、共有した相手ごとに許可する。表は service_role（Edge Function）だけが読み書きする。
create table if not exists public.google_calendar_add_grants (
  owner_user_id  uuid not null references public.users(id) on delete cascade,
  target_user_id uuid not null references public.users(id) on delete cascade,
  created_at     timestamptz not null default now(),
  primary key (owner_user_id, target_user_id),
  check (owner_user_id <> target_user_id)
);
comment on table public.google_calendar_add_grants is '持ち主→相手: 相手が、持ち主のメインの予定表に予定を追加・（自分が追加した予定を）編集できる許可。操作は google-calendar-api の peer_create_event / peer_update_event。追加のたびに持ち主へSlack通知';
alter table public.google_calendar_add_grants enable row level security;
revoke all on public.google_calendar_add_grants from anon, authenticated, public;
grant select, insert, update, delete on public.google_calendar_add_grants to service_role;
