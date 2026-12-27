-- 2026-12-27 お店の紹介文（媒体ごと）と、日付を決めて切り替える仕組み（店舗情報・紹介文・クーポン）
--   読む・直すのは、店舗情報と同じ仕事（shop_read・shop_update）。クーポンの今の内容は shp_current.fields.coupons に入る
alter table public.shp_media add column if not exists pr_title text not null default '', add column if not exists pr_body text not null default '';

create or replace function public.shp_save(p_brand uuid, p_version integer, p_shop jsonb, p_media jsonb, p_user uuid) returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare v_before jsonb; v_now integer; v_new integer; k text;
begin
  perform pg_advisory_xact_lock(hashtextextended('shp:' || p_brand::text, 0));
  select version into v_now from shp_shops where brand_id = p_brand;
  if coalesce(v_now, 0) <> p_version then return null; end if;
  v_before := shp_snapshot(p_brand);
  insert into shp_shops as s (brand_id, official_name, kana, postal_code, address, building, tel, access, hours, holiday, hours_note, site_url, version, updated_by, updated_at)
  values (p_brand, p_shop->>'official_name', p_shop->>'kana', p_shop->>'postal_code', p_shop->>'address', p_shop->>'building', p_shop->>'tel', p_shop->>'access',
          p_shop->'hours', p_shop->>'holiday', p_shop->>'hours_note', p_shop->>'site_url', 1, p_user, now())
  on conflict (brand_id) do update set official_name = excluded.official_name, kana = excluded.kana, postal_code = excluded.postal_code, address = excluded.address,
    building = excluded.building, tel = excluded.tel, access = excluded.access, hours = excluded.hours, holiday = excluded.holiday, hours_note = excluded.hours_note,
    site_url = excluded.site_url, version = s.version + 1, updated_by = excluded.updated_by, updated_at = now()
  returning version into v_new;
  for k in select jsonb_object_keys(p_media) loop
    -- 紹介文は、送られてこなければ（古い画面のまま保存されたら）、前の文を残す
    insert into shp_media as m (brand_id, media, name, name_before, name_after, access, pr_title, pr_body)
    values (p_brand, k, p_media->k->>'name', p_media->k->>'name_before', p_media->k->>'name_after', p_media->k->>'access', coalesce(p_media->k->>'pr_title', ''), coalesce(p_media->k->>'pr_body', ''))
    on conflict (brand_id, media) do update set name = excluded.name, name_before = excluded.name_before, name_after = excluded.name_after, access = excluded.access,
      pr_title = case when p_media->k ? 'pr_title' then excluded.pr_title else m.pr_title end, pr_body = case when p_media->k ? 'pr_body' then excluded.pr_body else m.pr_body end;
  end loop;
  insert into shp_log (brand_id, before, after, by_user) values (p_brand, v_before, shp_snapshot(p_brand), p_user);
  return v_new;
end $function$;

-- 日付が来たら媒体に入れる物。中身の形は shp_push の1件と同じ（expected と違っていたら、お店のパソコンは何もしない）
create table if not exists public.shp_scheduled (
  id uuid primary key default gen_random_uuid(), account_id uuid not null references public.crs_media_accounts(id), run_on date not null,
  changes jsonb not null check (jsonb_typeof(changes) = 'object'), expected jsonb not null check (jsonb_typeof(expected) = 'object'), note text not null default '',
  created_by uuid, created_at timestamptz not null default now(), queued_at timestamptz, job_id uuid, unique (account_id, run_on));
alter table public.shp_scheduled enable row level security;
revoke all on public.shp_scheduled from public, anon, authenticated;
grant select, insert, update, delete on public.shp_scheduled to service_role;

-- 夜0時すぎに、その日の分を並べる（3日を過ぎた物は、古いので動かさない）。登録してある紹介文も、同じ文に変える（前の文に戻さないため）
create or replace function public.shp_scheduled_run() returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
declare r public.shp_scheduled; n integer := 0; v_today date := (now() at time zone 'Asia/Tokyo')::date;
begin
  for r in select * from shp_scheduled where queued_at is null and run_on <= v_today and run_on > v_today - 3 order by run_on, account_id for update skip locked loop
    perform shp_push(jsonb_build_array(jsonb_build_object('account_id', r.account_id, 'changes', r.changes, 'expected', r.expected)), r.created_by);
    update shp_media m set pr_title = case when m.pr_title <> '' then coalesce(r.changes->>'pr_title', m.pr_title) else m.pr_title end, pr_body = case when m.pr_body <> '' then coalesce(r.changes->>'pr_body', m.pr_body) else m.pr_body end
      from crs_media_accounts a where a.id = r.account_id and m.brand_id = a.brand_id and m.media = a.media;
    update shp_scheduled set queued_at = now(), job_id = (select id from crs_push_jobs where account_id = r.account_id and kind = 'shop_update' and status = 'queued' limit 1) where id = r.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.shp_save(uuid, integer, jsonb, jsonb, uuid), public.shp_scheduled_run() from public, anon, authenticated;
grant execute on function public.shp_save(uuid, integer, jsonb, jsonb, uuid), public.shp_scheduled_run() to service_role;
select cron.schedule('shp-scheduled-run', '10,40 15-18 * * *', 'select public.shp_scheduled_run()');
