-- 2026-12-13 担当A: イベント（DB_イベント）の元データをSupabaseに作る（スプレッドシート脱却・社長OK）。
-- 背景: 元はスプレッドシート「DB_イベント」。手入力は GAS(saveEvent/deleteEvent)、自動取得（横浜アリーナ・日産スタジアム）は Mac mini が GAS(saveArenaEvents)経由で書き、
--       日報用に keiei-kd-refresh op=events がシートを kd_events へ写していた。→ 表 dash_events を正本にし、3つの書き手と読み手を切り替える。
-- 表: dash_events（id=自動取得 ya_日付_名前hash／手入力 8桁）・event_venue_stores（会場→対象店舗。自動取得イベントに付く。DB_会場店舗の代わり）
-- 初期データ: kd_events（シートの写し・245件前後）から入れる。切替の直前にもう一度 event_seed_from_kd() を実行して取りこぼしを無くす（既にある行は上書きしない）。
-- 権限: 見る=ログイン中の有効な全員／手入力の保存・削除=社長・マスター・本部・チーム長・店長／自動取得の書き込み=サービスロールのみ。
-- 【rollback】supabase/2026-12-13_events_to_db_ROLLBACK.sql
create table if not exists public.dash_events (
  id text primary key,
  event_date date not null,
  name text not null,
  venue text not null default '',
  stores text not null default '',          -- 対象店舗名をカンマ区切り（空=全店向け）。シートと同じ形
  memo text not null default '',
  source text not null default 'manual' check (source in ('manual','auto')),
  updated_by_name text,
  updated_at timestamptz not null default now()
);
create index if not exists dash_events_date_idx on public.dash_events (event_date);
create table if not exists public.event_venue_stores (
  venue text primary key,
  stores text not null default ''
);
alter table public.dash_events enable row level security;
alter table public.event_venue_stores enable row level security;
revoke all on public.dash_events, public.event_venue_stores from public, anon, authenticated;

create or replace function public._event_can_edit() returns boolean
language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.users u where u.id = auth.uid() and u.is_active
         and (u.is_master or u.role = any (array['CEO','HQ','TEAM','TENCHO'])));
$$;

create or replace function public.event_list()
returns table (id text, event_date date, name text, venue text, stores text, memo text)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.is_active) then raise exception 'ログインが必要です'; end if;
  return query select e.id, e.event_date, e.name, e.venue, e.stores, e.memo from public.dash_events e order by e.event_date, e.id;
end $$;

create or replace function public.event_save(p_id text, p_date date, p_name text, p_venue text, p_stores text, p_memo text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_id text := nullif(trim(coalesce(p_id,'')),''); v_name text; v_by text;
begin
  if not public._event_can_edit() then raise exception 'イベントを編集する権限がありません'; end if;
  if p_date is null or trim(coalesce(p_name,'')) = '' then raise exception '日付とイベント名が必要です'; end if;
  if v_id is null then v_id := left(replace(gen_random_uuid()::text,'-',''), 8); end if;
  select u.name into v_by from public.users u where u.id = auth.uid();
  insert into public.dash_events (id, event_date, name, venue, stores, memo, source, updated_by_name, updated_at)
  values (v_id, p_date, trim(p_name), trim(coalesce(p_venue,'')), trim(coalesce(p_stores,'')), left(coalesce(p_memo,''),300), 'manual', v_by, now())
  on conflict (id) do update set event_date = excluded.event_date, name = excluded.name, venue = excluded.venue, stores = excluded.stores,
     memo = excluded.memo, updated_by_name = excluded.updated_by_name, updated_at = now();   -- 自動取得行を画面で直したときも source は元のまま
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.event_delete(p_id text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_n int;
begin
  if not public._event_can_edit() then raise exception 'イベントを削除する権限がありません'; end if;
  delete from public.dash_events where id = trim(coalesce(p_id,''));
  get diagnostics v_n = row_count;
  if v_n = 0 then raise exception '該当イベントが見つかりません'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- 自動取得（Mac mini の arena-events / nissan-stadium-events）: GAS saveArenaEvents と同じ動き。サービスロール専用。
--  ・取得した月の範囲にある「この会場の自動取得行(ya_…)」のうち今回届かなかったものは掲載終了として削除、範囲外の自動行・手入力は残す。
--  ・IDは ya_日付_名前md5の先頭6桁（GASと同じ→毎回同じID＝冪等）。対象店舗は event_venue_stores から付ける。
create or replace function public.event_arena_save(p_venue text, p_months jsonb, p_events jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_venue text := coalesce(nullif(trim(p_venue),''), '横浜アリーナ'); v_stores text; v_up int := 0; v_rm int := 0; e jsonb; v_id text; v_ids text[] := '{}';
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'forbidden' using errcode = '42501'; end if;
  -- 会場は対応表（event_venue_stores）にある名前だけ受ける。月は YYYY-MM の形だけ。p_months が空なら何も消さない。
  select s.stores into v_stores from public.event_venue_stores s where s.venue = v_venue;
  if not found then raise exception '会場が対応表にありません: %', v_venue; end if;
  if exists (select 1 from jsonb_array_elements_text(coalesce(p_months,'[]'::jsonb)) m where m !~ '^\d{4}-(0[1-9]|1[0-2])$') then raise exception '月の形式が不正です'; end if;
  for e in select * from jsonb_array_elements(coalesce(p_events,'[]'::jsonb)) loop
    if (e->>'date') !~ '^\d{4}-\d{2}-\d{2}$' or trim(coalesce(e->>'name','')) = '' then continue; end if;
    v_id := 'ya_' || replace(e->>'date','-','') || '_' || left(md5(e->>'name'), 6);
    v_ids := v_ids || v_id;
    insert into public.dash_events (id, event_date, name, venue, stores, memo, source, updated_by_name, updated_at)
    values (v_id, (e->>'date')::date, e->>'name', v_venue, v_stores, '自動取得', 'auto', '自動取得', now())
    on conflict (id) do update set event_date = excluded.event_date, name = excluded.name, venue = excluded.venue, stores = excluded.stores,
       memo = '自動取得', source = 'auto', updated_by_name = '自動取得', updated_at = now();
    v_up := v_up + 1;
  end loop;
  delete from public.dash_events d where d.id like 'ya\_%' escape '\' and d.venue = v_venue
     and to_char(d.event_date, 'YYYY-MM') in (select jsonb_array_elements_text(coalesce(p_months,'[]'::jsonb)))
     and not (d.id = any (v_ids));
  get diagnostics v_rm = row_count;
  return jsonb_build_object('ok', true, 'upserted', v_up, 'removed', v_rm, 'stores', case when v_stores = '' then '[]'::jsonb else to_jsonb(regexp_split_to_array(v_stores, '\s*[,、]\s*')) end);
end $$;

-- kd_events（シートの写し）から取り込む。初回と、切替の直前の取りこぼし防止に使う（既にある行は触らない）。社長・本部・マスターのみ。
create or replace function public.event_seed_from_kd()
returns integer language plpgsql security definer set search_path to 'public' as $$
declare v_n int;
begin
  if not (public._is_request_admin() or coalesce(auth.role(),'') = 'service_role') then raise exception '権限がありません'; end if;
  insert into public.dash_events (id, event_date, name, venue, stores, memo, source, updated_by_name)
  select k.event_id, k.event_date, k.event_name, coalesce(k.venue_name,''), array_to_string(k.target_store_names, ', '), coalesce(k.memo,''),
         case when k.event_id like 'ya\_%' escape '\' or k.memo = '自動取得' then 'auto' else 'manual' end, '移行'
    from public.kd_events k on conflict (id) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- 会場→対象店舗（既存イベントの対象店舗と同じ内容。シートの「DB_会場店舗」の代わり）
insert into public.event_venue_stores (venue, stores) values
  ('横浜アリーナ', '黒霧屋 新横浜, 鶏武者 新横浜, じんべえ 新横浜店'),
  ('日産スタジアム', '黒霧屋 新横浜, 鶏武者 新横浜, じんべえ 新横浜店')
on conflict (venue) do nothing;
-- 初回の取り込み（適用時点の kd_events から。SQL実行者はサービス/管理者権限なので関数を使わず直接入れる）
insert into public.dash_events (id, event_date, name, venue, stores, memo, source, updated_by_name)
select k.event_id, k.event_date, k.event_name, coalesce(k.venue_name,''), array_to_string(k.target_store_names, ', '), coalesce(k.memo,''),
       case when k.event_id like 'ya\_%' escape '\' or k.memo = '自動取得' then 'auto' else 'manual' end, '移行'
  from public.kd_events k on conflict (id) do nothing;
revoke all on function public._event_can_edit(), public.event_list(), public.event_save(text,date,text,text,text,text), public.event_delete(text),
  public.event_arena_save(text,jsonb,jsonb), public.event_seed_from_kd() from public, anon, authenticated;
grant execute on function public._event_can_edit(), public.event_list(), public.event_save(text,date,text,text,text,text), public.event_delete(text), public.event_seed_from_kd() to authenticated;
grant execute on function public.event_arena_save(text,jsonb,jsonb) to service_role;
select public.ns_rt_attach('public.dash_events', 'ns:event');
