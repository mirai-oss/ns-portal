-- Googleカレンダー連携: よく使う場所（会社で共有。「事務所」などの名前で場所の候補に出す）（担当F・2026-12-14）
-- 初期データ（事務所の住所など）は、この公開側のファイルには書かない（非公開側の別ファイルで登録する）。
create table if not exists public.google_calendar_saved_places (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) between 1 and 60),
  address    text not null check (char_length(address) between 1 and 300),
  place_id   text,
  created_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists google_calendar_saved_places_name_uq on public.google_calendar_saved_places (lower(name));
comment on table public.google_calendar_saved_places is 'よく使う場所（会社共有）。読み書きは google-calendar-api（service_role）だけ。登録・削除は対象ロールの利用者（削除は登録者かマスターのみ）';
alter table public.google_calendar_saved_places enable row level security;
revoke all on public.google_calendar_saved_places from anon, authenticated, public;
grant select, insert, update, delete on public.google_calendar_saved_places to service_role;
