-- 入金チェックの対象店舗（担当A・2026-12-11・社長 OK待ち）。ルールが合う店（当日分か前日分の入金）だけ最初に入れる。入金のやり方が違う店は入れない。
-- 戻し方: drop table public.deposit_check_config;（Edge Function deposit-check は対象 0 店で何も送らない）
create table if not exists public.deposit_check_config (
  store_id uuid primary key references public.stores(id),
  enabled boolean not null default true,
  note text,
  created_at timestamptz not null default now()
);
alter table public.deposit_check_config enable row level security;
revoke all on public.deposit_check_config from public, anon, authenticated;
insert into public.deposit_check_config (store_id, note)
select id, '2026-12-11 初期（当日分／前日分のどちらかに合う店）' from public.stores
where name in ('鳥一代 本店','鳥一代 はなれ','芝の鳥一代','鳥一代 恵比寿','秋葉原 肉寿司','鳥一代 新橋','鶏武者 新横浜','黒霧屋 新横浜')
on conflict (store_id) do nothing;
