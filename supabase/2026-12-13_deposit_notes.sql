-- 入金メモ（入金管理の日別の備考）をスプレッドシートからデータベースへ移す。2026-12-13（担当A・社長 OK待ち）
-- 目的: スプレッドシート（DB_入金備考）経由だと読み込みに10〜30秒かかるため。社長方針「スプレッドシートは今後なくしていく」。
-- 内容: 新テーブル deposit_notes（RLS有効・ポリシー無し＝RPCのみ）と RPC 3つ。既存のテーブル・ビューは変更しない。
--   ・deposit_note_list(): 入金の画面を見られる人（社長・マスター・本部・チーム長は全店／店長は担当店）が読める（kd_deposit_daily と同じ条件）
--   ・deposit_note_set(店舗名,日付,メモ): 社長・本部・マスターのみ（今の画面と同じ）。空のメモは削除
--   ・deposit_note_import(jsonb): 1回きりの移行用。社長・本部のみ。すでにあるメモは上書きしない
--   ・変更の合図: ns_rt_attach で ns:deposit_note の合図（中身なし）を付ける（担当Fの仕組み）
-- 戻し方: 2026-12-13_deposit_notes_ROLLBACK.sql

create table if not exists public.deposit_notes (
  store_id uuid not null references public.stores(id),
  note_date date not null,
  note text not null,
  updated_by uuid,
  updated_by_name text,
  updated_at timestamptz not null default now(),
  primary key (store_id, note_date)
);
alter table public.deposit_notes enable row level security;
revoke all on public.deposit_notes from public, anon, authenticated;

-- 一覧
create or replace function public.deposit_note_list()
returns table (store_name text, note_date date, note text, updated_by_name text, updated_at timestamptz)
language plpgsql stable security definer set search_path to 'public'
as $$
begin
  if not exists (
    select 1 from public.users u
     where u.id = auth.uid() and u.is_active
       and (u.is_master or u.role = any (array['CEO','HQ','TEAM','TENCHO']))
  ) then raise exception '入金メモを見る権限がありません'; end if;
  return query
    select s.name::text, n.note_date, n.note, n.updated_by_name, n.updated_at
      from public.deposit_notes n join public.stores s on s.id = n.store_id
     where exists (select 1 from public.users u where u.id = auth.uid() and u.is_active
                     and (u.is_master or u.role = any (array['CEO','HQ','TEAM'])
                          or (u.role = 'TENCHO' and exists (select 1 from public.user_stores us where us.user_id = u.id and us.store_id = n.store_id))))
     order by n.note_date, s.name;
end $$;

-- 保存・削除（空文字＝削除）
create or replace function public.deposit_note_set(p_store_name text, p_date date, p_note text)
returns boolean
language plpgsql security definer set search_path to 'public'
as $$
declare v_store uuid; v_name text; v_note text := nullif(trim(coalesce(p_note,'')),'');
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  if p_date is null then raise exception '日付を入れてください'; end if;
  select id into v_store from public.stores where name = p_store_name limit 1;
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  if v_note is null then
    delete from public.deposit_notes where store_id = v_store and note_date = p_date;
  else
    insert into public.deposit_notes (store_id, note_date, note, updated_by, updated_by_name, updated_at)
    values (v_store, p_date, v_note, auth.uid(), v_name, now())
    on conflict (store_id, note_date) do update
      set note = excluded.note, updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now();
  end if;
  return true;
end $$;

-- 1回きりの移行（[{store, date, note}, ...]）。すでにあるメモは上書きしない。登録した件数を返す
create or replace function public.deposit_note_import(p_rows jsonb)
returns integer
language plpgsql security definer set search_path to 'public'
as $$
declare r jsonb; v_store uuid; v_n integer := 0; v_name text; v_note text; v_date date;
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  for r in select * from jsonb_array_elements(coalesce(p_rows,'[]'::jsonb)) loop
    v_note := nullif(trim(coalesce(r->>'note','')),'');
    begin v_date := (r->>'date')::date; exception when others then v_date := null; end;
    select id into v_store from public.stores where name = (r->>'store') limit 1;
    if v_note is null or v_date is null or v_store is null then continue; end if;
    insert into public.deposit_notes (store_id, note_date, note, updated_by, updated_by_name)
    values (v_store, v_date, v_note, auth.uid(), v_name || '（移行）')
    on conflict (store_id, note_date) do nothing;
    if found then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end $$;

revoke all on function public.deposit_note_list(), public.deposit_note_set(text,date,text), public.deposit_note_import(jsonb) from public, anon;
grant execute on function public.deposit_note_list(), public.deposit_note_set(text,date,text), public.deposit_note_import(jsonb) to authenticated;

-- 変更の合図（中身なし）。担当Fの ns_rt_attach
select public.ns_rt_attach('public.deposit_notes', 'ns:deposit_note');
