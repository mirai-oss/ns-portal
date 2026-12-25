-- 現場の画面 第3段（2026-12-25 社長）: 料理ごとの台数とメモ／料理と商品マニュアルの結び付け
-- 商品マニュアルの中身は、日報アプリの manual_items（category='商品マニュアル'）。ここには持たない。25e の後に流す。何度流しても同じ結果。戻し: 2026-12-25l_floor_item_memo_rollback.sql
begin;
alter table public.flr_items add column if not exists qty int check (qty between 1 and 99);
alter table public.flr_items add column if not exists memo text not null default '' check (char_length(memo) <= 100);

create table if not exists public.flr_dish_manuals (     -- 名前が違う料理とマニュアルを、手で結んだ分だけ。同じ名前なら自動で結ぶので、ここには入らない
  store_id uuid not null references public.stores(id),
  name_key text not null check (char_length(name_key) between 1 and 200),
  manual_id uuid not null references public.manual_items(id) on delete cascade,
  updated_by uuid references public.users(id),
  updated_at timestamptz not null default now(),
  primary key (store_id, name_key)
);
alter table public.flr_dish_manuals enable row level security;
revoke all on public.flr_dish_manuals from anon, authenticated;
grant select, insert, update, delete on public.flr_dish_manuals to service_role;
insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
values ('flr_dish_manuals', 'corp', 'none', 'excluded', '現場の画面。service_role だけが読み書き。見える店の判定は Edge Function floor-api')
on conflict (table_name) do nothing;
commit;
