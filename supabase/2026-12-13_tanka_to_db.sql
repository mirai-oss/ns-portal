-- 2026-12-13 担当A: 設定単価（店舗×媒体の想定客単価・平均1組人数・電話CV）の元データをSupabaseに作る（スプレッドシート脱却・社長OK）。
-- 背景: これまでは管理シート「⚙単価設定」が元で、GAS(saveTanka/deleteTanka)が書き、画面は GAS action:data(keys=単価設定)で読んでいた。
-- 表: ad_unit_prices（店舗名は管理シートの表記のまま。空=全店共通）。初期データはダッシュボードの画面から tanka_import で1回だけ入れる（シートの内容を読めるのは画面側のため）。
-- 権限: 見る=社長・マスター・本部・チーム長・店長（店長は全行を見られる＝シートと同じ。単価の予想売上計算に使うため）。
--       書く=全店共通(店舗空)は社長・本部・マスターのみ。店舗指定は _target_can_edit（店舗名が stores と一致するとき）／一致しない表記は社長・本部のみ。
-- 【rollback】supabase/2026-12-13_tanka_to_db_ROLLBACK.sql
create table if not exists public.ad_unit_prices (
  store_name text not null default '',
  media_name text not null,
  price numeric not null check (price > 0),
  avg_people numeric,
  phone_cv numeric,
  memo text not null default '',
  updated_by uuid, updated_by_name text,
  updated_at timestamptz not null default now(),
  primary key (store_name, media_name)
);
alter table public.ad_unit_prices enable row level security;
revoke all on public.ad_unit_prices from public, anon, authenticated;

create or replace function public._tanka_can_edit(p_store text) returns boolean
language plpgsql stable security definer set search_path to 'public' as $$
declare v_id uuid;
begin
  if coalesce(p_store,'') = '' then return public._is_request_admin(); end if;
  select id into v_id from public.stores where name = p_store limit 1;
  if v_id is null then return public._is_request_admin(); end if;
  return public._target_can_edit(v_id);
end $$;

create or replace function public.tanka_list()
returns table (store_name text, media_name text, price numeric, avg_people numeric, phone_cv numeric, memo text)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.is_active
       and (u.is_master or u.role = any (array['CEO','HQ','TEAM','TENCHO']))) then raise exception '単価設定を見る権限がありません'; end if;
  return query select p.store_name, p.media_name, p.price, p.avg_people, p.phone_cv, p.memo from public.ad_unit_prices p order by p.store_name, p.media_name;
end $$;

create or replace function public.tanka_save(p_store text, p_media text, p_price numeric, p_avg numeric, p_cv numeric, p_memo text, p_old_store text, p_old_media text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store text := trim(coalesce(p_store,'')); v_media text := trim(coalesce(p_media,'')); v_os text := trim(coalesce(p_old_store,'')); v_om text := trim(coalesce(p_old_media,''));
  v_cv numeric := coalesce(p_cv,0); v_name text;
begin
  if not (coalesce(p_price,0) > 0) then raise exception '設定単価は1以上の数字で入力してください'; end if;
  if v_media = '' then raise exception '媒体を入力してください'; end if;
  if not public._tanka_can_edit(v_store) then raise exception '全店共通の単価設定は社長・本部のみ編集できます'; end if;
  if v_om <> '' and (v_os <> v_store or v_om <> v_media) then
    if not public._tanka_can_edit(v_os) then raise exception '元の店舗の単価設定を編集する権限がありません'; end if;
    delete from public.ad_unit_prices where store_name = v_os and media_name = v_om;
  end if;
  if v_cv >= 1 then v_cv := v_cv / 100; end if;   -- 30でも0.3でもOK（GASと同じ）
  select u.name into v_name from public.users u where u.id = auth.uid();
  insert into public.ad_unit_prices (store_name, media_name, price, avg_people, phone_cv, memo, updated_by, updated_by_name, updated_at)
  values (v_store, v_media, p_price, nullif(p_avg,0), nullif(v_cv,0), left(coalesce(p_memo,''),200), auth.uid(), v_name, now())
  on conflict (store_name, media_name) do update set price = excluded.price, avg_people = excluded.avg_people, phone_cv = excluded.phone_cv,
    memo = excluded.memo, updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.tanka_delete(p_store text, p_media text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store text := trim(coalesce(p_store,'')); v_media text := trim(coalesce(p_media,'')); v_n int;
begin
  if not public._tanka_can_edit(v_store) then raise exception 'この単価設定を削除する権限がありません'; end if;
  delete from public.ad_unit_prices where store_name = v_store and media_name = v_media;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'deleted', v_n);
end $$;

-- 初期データ（1回きり・社長/本部/マスターのみ・既にある行は上書きしない）。rows=[{store,media,price,avg,cv,memo}]
create or replace function public.tanka_import(p_rows jsonb)
returns integer language plpgsql security definer set search_path to 'public' as $$
declare r jsonb; v_n int := 0; v_price numeric; v_cv numeric; v_name text;
begin
  if not public._is_request_admin() then raise exception '社長・本部のみ使えます'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  for r in select * from jsonb_array_elements(coalesce(p_rows,'[]'::jsonb)) loop
    begin v_price := (r->>'price')::numeric; exception when others then v_price := null; end;
    if v_price is null or not (v_price > 0) or trim(coalesce(r->>'media','')) = '' then continue; end if;
    begin v_cv := nullif(r->>'cv','')::numeric; exception when others then v_cv := null; end;
    if coalesce(v_cv,0) >= 1 then v_cv := v_cv / 100; end if;
    insert into public.ad_unit_prices (store_name, media_name, price, avg_people, phone_cv, memo, updated_by, updated_by_name)
    values (trim(coalesce(r->>'store','')), trim(r->>'media'), v_price, nullif((r->>'avg')::numeric,0), nullif(v_cv,0), left(coalesce(r->>'memo',''),200), auth.uid(), v_name || '（移行）')
    on conflict (store_name, media_name) do nothing;
    if found then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end $$;

revoke all on function public._tanka_can_edit(text), public.tanka_list(), public.tanka_save(text,text,numeric,numeric,numeric,text,text,text), public.tanka_delete(text,text), public.tanka_import(jsonb) from public, anon;
grant execute on function public.tanka_list(), public.tanka_save(text,text,numeric,numeric,numeric,text,text,text), public.tanka_delete(text,text), public.tanka_import(jsonb) to authenticated;
select public.ns_rt_attach('public.ad_unit_prices', 'ns:tanka');
