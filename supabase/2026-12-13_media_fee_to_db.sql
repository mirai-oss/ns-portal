-- 2026-12-13 担当A: 媒体の手数料設定（媒体×店舗の集客手数料の計算式）の元データをSupabaseに作る（スプレッドシート脱却・社長OK）。
-- 背景: 管理シート「⚙媒体手数料設定」が元で、GAS(saveMediaFee/deleteMediaFee)が書き、画面は GAS action:data(keys=媒体手数料設定)で読んでいた。読むのは経営ダッシュボードの予約分析だけ。
-- 表: media_fee_settings（キー=媒体×店舗。店舗が空=全店共通）。初期データは単価と同じく、画面から media_fee_import で1回だけ入れる。
-- 権限: 単価設定と同じ（見る=社長・マスター・本部・チーム長・店長／書く=全店共通は社長・本部・マスターのみ、店舗指定は _tanka_can_edit）。
-- 【rollback】supabase/2026-12-13_media_fee_to_db_ROLLBACK.sql
create table if not exists public.media_fee_settings (
  media_name text not null,
  store_name text not null default '',
  method text not null check (method in ('予約売上 × 手数料率','予約人数 × 単価','予約件数 × 単価','固定費')),
  value text not null,
  plan text not null default '',
  memo text not null default '',
  updated_by uuid, updated_by_name text,
  updated_at timestamptz not null default now(),
  primary key (media_name, store_name)
);
alter table public.media_fee_settings enable row level security;
revoke all on public.media_fee_settings from public, anon, authenticated;

create or replace function public.media_fee_list()
returns table (media_name text, method text, value text, store_name text, plan text, memo text)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.is_active
       and (u.is_master or u.role = any (array['CEO','HQ','TEAM','TENCHO']))) then raise exception '媒体手数料設定を見る権限がありません'; end if;
  return query select m.media_name, m.method, m.value, m.store_name, m.plan, m.memo from public.media_fee_settings m order by m.media_name, m.store_name;
end $$;

create or replace function public.media_fee_save(p_media text, p_method text, p_value text, p_store text, p_plan text, p_memo text, p_old_media text, p_old_store text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_media text := trim(coalesce(p_media,'')); v_store text := trim(coalesce(p_store,'')); v_om text := coalesce(nullif(trim(coalesce(p_old_media,'')),''), trim(coalesce(p_media,''))); v_os text := trim(coalesce(p_old_store,'')); v_name text;
begin
  if v_media = '' then raise exception '媒体を選択してください'; end if;
  if p_method not in ('予約売上 × 手数料率','予約人数 × 単価','予約件数 × 単価','固定費') then raise exception '計算方式が不正です'; end if;
  if trim(coalesce(p_value,'')) = '' then raise exception '手数料率／単価を入力してください'; end if;
  if not public._tanka_can_edit(v_store) then raise exception '全店共通の手数料設定は社長・本部のみ編集できます'; end if;
  if (v_os <> v_store or v_om <> v_media) and exists (select 1 from public.media_fee_settings where media_name = v_om and store_name = v_os) then
    if not public._tanka_can_edit(v_os) then raise exception '元の店舗の手数料設定を編集する権限がありません'; end if;
    delete from public.media_fee_settings where media_name = v_om and store_name = v_os;
  end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  insert into public.media_fee_settings (media_name, store_name, method, value, plan, memo, updated_by, updated_by_name, updated_at)
  values (v_media, v_store, p_method, trim(p_value), trim(coalesce(p_plan,'')), left(coalesce(p_memo,''),200), auth.uid(), v_name, now())
  on conflict (media_name, store_name) do update set method = excluded.method, value = excluded.value, plan = excluded.plan, memo = excluded.memo,
    updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.media_fee_delete(p_media text, p_store text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store text := trim(coalesce(p_store,'')); v_media text := trim(coalesce(p_media,'')); v_n int;
begin
  if not public._tanka_can_edit(v_store) then raise exception 'この手数料設定を削除する権限がありません'; end if;
  delete from public.media_fee_settings where media_name = v_media and store_name = v_store;
  get diagnostics v_n = row_count;
  if v_n = 0 then raise exception '該当の設定が見つかりませんでした（既に削除済みかもしれません）'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- 初期データ（1回きり・社長/本部/マスターのみ・既にある行は上書きしない）。rows=[{media,method,value,store,plan,memo}]
create or replace function public.media_fee_import(p_rows jsonb)
returns integer language plpgsql security definer set search_path to 'public' as $$
declare r jsonb; v_n int := 0; v_name text;
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  for r in select * from jsonb_array_elements(coalesce(p_rows,'[]'::jsonb)) loop
    if trim(coalesce(r->>'media','')) = '' or trim(coalesce(r->>'value','')) = ''
       or (r->>'method') not in ('予約売上 × 手数料率','予約人数 × 単価','予約件数 × 単価','固定費') then continue; end if;
    insert into public.media_fee_settings (media_name, store_name, method, value, plan, memo, updated_by, updated_by_name)
    values (trim(r->>'media'), trim(coalesce(r->>'store','')), r->>'method', trim(r->>'value'), trim(coalesce(r->>'plan','')), left(coalesce(r->>'memo',''),200), auth.uid(), v_name || '（移行）')
    on conflict (media_name, store_name) do nothing;
    if found then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end $$;

revoke all on function public.media_fee_list(), public.media_fee_save(text,text,text,text,text,text,text,text), public.media_fee_delete(text,text), public.media_fee_import(jsonb) from public, anon;
grant execute on function public.media_fee_list(), public.media_fee_save(text,text,text,text,text,text,text,text), public.media_fee_delete(text,text), public.media_fee_import(jsonb) to authenticated;
select public.ns_rt_attach('public.media_fee_settings', 'ns:mediafee');
