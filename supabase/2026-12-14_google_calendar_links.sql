-- Googleカレンダー連携 段階1（担当F・設計書 docs/設計書_Googleカレンダー連携_2026-12-14.md §3.2/§7）
-- 3表とも RLS有効・ポリシー無し・anon/authenticatedの権限なし＝サービスロール（Edge Function）専用。
-- 戻し: 2026-12-14_google_calendar_links_ROLLBACK.sql
begin;

create table if not exists public.google_calendar_links (
  user_id            uuid primary key references public.users(id) on delete cascade,
  google_email       text not null,
  google_sub         text not null,
  token_cipher       text not null,                 -- AES-256-GCM（base64: iv + 暗号文）。鍵はSupabase Secrets（表には置かない）
  key_version        integer not null default 1,    -- どの版の鍵で暗号化したか（鍵の入れ替え用）
  scopes             text not null,
  shift_calendar_id  text,                          -- 専用「N-Styleシフト」カレンダーのID（段階2で使用）
  shift_sync_enabled boolean not null default false,
  connected_at       timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create table if not exists public.google_calendar_oauth_states (
  state_hash    text primary key,                   -- stateのsha256（stateそのものは保存しない）
  user_id       uuid not null references public.users(id) on delete cascade,
  code_verifier text not null,                      -- PKCE（10分で失効・使い捨て）
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '10 minutes',
  used_at       timestamptz
);

create table if not exists public.google_calendar_audit (
  id         bigserial primary key,
  user_id    uuid,
  action     text not null,                         -- connect / disconnect / acl_add / acl_remove / event_create ... （トークン・予定の中身は入れない）
  detail     jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.google_calendar_links       enable row level security;
alter table public.google_calendar_oauth_states enable row level security;
alter table public.google_calendar_audit        enable row level security;
revoke all on public.google_calendar_links, public.google_calendar_oauth_states, public.google_calendar_audit from anon, authenticated, public;
revoke all on sequence public.google_calendar_audit_id_seq from anon, authenticated, public;
grant all on public.google_calendar_links, public.google_calendar_oauth_states, public.google_calendar_audit to service_role;
grant usage, select on sequence public.google_calendar_audit_id_seq to service_role;

commit;
