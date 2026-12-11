-- レジ金差異（入金管理）2026-12-11（担当A・社長 OK待ち）
-- 目的: 実際の現金とレジ（売上）の現金がずれたとき、店舗×日付で差異を入れて入金予定を調整する。月ごとの合計も出せる。
-- 符号: amount がプラス＝実際の現金がレジより多い（過剰）／マイナス＝不足。入金予定 ＝ 現金売上 ＋ 差異。
-- 影響: 新テーブル deposit_variances（RLS有効・ポリシー無し＝RPCのみ）と RPC 3つ（社長・本部・マスターのみ）。
--       既存のテーブル・ビュー（kd_*）は一切変更しない。
-- 戻し方: drop function deposit_variance_list(), deposit_variance_add(text,date,numeric,text), deposit_variance_delete(uuid); drop table deposit_variances;

create table if not exists public.deposit_variances (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id),
  variance_date date not null,
  amount numeric not null check (amount <> 0),
  note text,
  entered_by uuid,
  entered_by_name text,
  created_at timestamptz not null default now()
);
create index if not exists deposit_variances_store_date_idx on public.deposit_variances (store_id, variance_date);
alter table public.deposit_variances enable row level security;
revoke all on public.deposit_variances from public, anon, authenticated;

-- 一覧（全期間・社長/本部のみ）
create or replace function public.deposit_variance_list()
returns table (id uuid, store_name text, variance_date date, amount numeric, note text, entered_by_name text, created_at timestamptz)
language plpgsql stable security definer set search_path to 'public'
as $$
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  return query
    select v.id, s.name::text, v.variance_date, v.amount, v.note, v.entered_by_name, v.created_at
    from public.deposit_variances v join public.stores s on s.id = v.store_id
    order by v.variance_date, v.created_at;
end $$;

-- 追加
create or replace function public.deposit_variance_add(p_store_name text, p_date date, p_amount numeric, p_note text default null)
returns uuid
language plpgsql security definer set search_path to 'public'
as $$
declare v_store uuid; v_name text; v_id uuid;
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  if p_amount is null or p_amount = 0 then raise exception '金額を入れてください（0円は登録できません）'; end if;
  if p_date is null then raise exception '日付を入れてください'; end if;
  select id into v_store from public.stores where name = p_store_name limit 1;
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  insert into public.deposit_variances (store_id, variance_date, amount, note, entered_by, entered_by_name)
  values (v_store, p_date, round(p_amount), nullif(trim(coalesce(p_note,'')),''), auth.uid(), v_name)
  returning id into v_id;
  return v_id;
end $$;

-- 削除（入れ間違い用）
create or replace function public.deposit_variance_delete(p_id uuid)
returns boolean
language plpgsql security definer set search_path to 'public'
as $$
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  delete from public.deposit_variances where id = p_id;
  return found;
end $$;

revoke all on function public.deposit_variance_list() from public, anon;
revoke all on function public.deposit_variance_add(text, date, numeric, text) from public, anon;
revoke all on function public.deposit_variance_delete(uuid) from public, anon;
grant execute on function public.deposit_variance_list() to authenticated;
grant execute on function public.deposit_variance_add(text, date, numeric, text) to authenticated;
grant execute on function public.deposit_variance_delete(uuid) to authenticated;
