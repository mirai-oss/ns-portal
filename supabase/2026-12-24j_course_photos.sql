-- コース管理の第5段（前半）: コースの写真と、媒体ごとの切り抜き（2026-12-24）
-- 2026-12-24i_media_logins.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-24j_course_photos_rollback.sql
-- 読み書きは Edge Function course-api（service_role）だけ（RLS有効・ポリシーなし）。
-- 写真の置き場は、今ある公開の bucket gbp-media（2026-12-23_gbp_core.sql）。今の crs_courses.photo_url は変えない。
begin;

-- コースの写真。時期ごとの内容が変わっても共通（course_family_id = crs_courses.family_id）
create table if not exists public.crs_photos (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id),
  course_family_id uuid not null,
  url text not null,
  path text not null,
  width int not null check (width > 0),
  height int not null check (height > 0),
  bytes int not null,
  caption text not null default '' check (char_length(caption) <= 30),
  sort_order int not null default 0,
  is_active boolean not null default true, -- 消した写真は false（置き場の物は残す）
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);
create index if not exists crs_photos_family_ix on public.crs_photos(course_family_id, sort_order);

-- 媒体ごとの切り抜き。x, y, w, h は、元の写真に対する割合（0〜1）
create table if not exists public.crs_photo_crops (
  photo_id uuid not null references public.crs_photos(id) on delete cascade,
  media text not null check (media in ('tabelog','hotpepper','gnavi')),
  x double precision not null check (x >= 0 and x <= 1),
  y double precision not null check (y >= 0 and y <= 1),
  w double precision not null check (w > 0 and w <= 1),
  h double precision not null check (h > 0 and h <= 1),
  enabled boolean not null default true,   -- この媒体で使うか
  out_url text,                            -- 切り抜いた写真（保存していなければ null）
  out_path text,
  out_width int,
  out_height int,
  updated_at timestamptz not null default now(),
  unique (photo_id, media)
);

do $$
declare t text;
begin
  foreach t in array array['crs_photos','crs_photo_crops'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', 'none', 'excluded', 'コース管理。service_role だけが読み書き。見える法人・店の判定は Edge Function course-api'
  from (values ('crs_photos'), ('crs_photo_crops')) v(t)
on conflict (table_name) do nothing;

commit;
