-- 2026-12-13 担当A: 広告（広告費・広告効果・除外設定）の元データをSupabaseに作る【段階1: 表と保存関数と初期データ。画面・更新プログラムはまだ変えない】（スプレッドシート脱却・社長OK）
-- 背景: 元データは管理シート(💾広告費DB・💾売上DB・広告除外設定)で、keiei-kd-refresh が kd_ad_monthly へ写している。段階2で kd_ad_monthly をこの3表から作る形に変え、
--   段階3でダッシュボードの保存を下の関数へ、段階4で請求書の自動入力(ad-cost-reflect)をこの表へ切り替える。
-- 初期データ: いまの kd_ad_monthly（943行）から作る（広告費=plan_breakdownを1プラン1行・広告効果・除外）。重複は何もしない(do nothing)。
-- 権限: 閲覧=直接不可（RPC経由）。保存=マスター・CEO・HQ・TEAM は全店、TENCHO は担当店（目標と同じ _target_can_edit）。
-- 【rollback】supabase/2026-12-13_ad_to_db_ROLLBACK.sql
create table if not exists public.ad_costs (
  store_id uuid not null references public.stores(id),
  brand_name text not null default '',   -- 2枚看板の看板名（通常は空）。kd_ad_monthly と同じくキーの一部
  year_month text not null check (year_month ~ '^\d{4}-\d{2}$'),
  media_name text not null,
  plan_name text not null default '一式',
  amount numeric not null check (amount > 0),
  memo text not null default '',
  source text not null default '手入力',
  updated_by uuid, updated_by_name text,
  updated_at timestamptz not null default now(),
  primary key (store_id, brand_name, year_month, media_name, plan_name)
);
create table if not exists public.ad_effects (
  store_id uuid not null references public.stores(id),
  brand_name text not null default '',
  year_month text not null check (year_month ~ '^\d{4}-\d{2}$'),
  media_name text not null,
  access_count numeric, net_groups numeric, net_people numeric, tel_count numeric,
  total_groups numeric, total_people numeric, total_sales numeric, acquisition_fee numeric,
  updated_by uuid, updated_by_name text,
  updated_at timestamptz not null default now(),
  primary key (store_id, brand_name, year_month, media_name)
);
create table if not exists public.ad_exclusions (
  store_id uuid not null references public.stores(id),
  year_month text not null check (year_month ~ '^\d{4}-\d{2}$'),
  updated_by uuid, updated_by_name text,
  updated_at timestamptz not null default now(),
  primary key (store_id, year_month)
);
alter table public.ad_costs enable row level security;
alter table public.ad_effects enable row level security;
alter table public.ad_exclusions enable row level security;
revoke all on public.ad_costs, public.ad_effects, public.ad_exclusions from public, anon, authenticated;

-- 初期データ（いまの集計表から）
insert into public.ad_costs (store_id, brand_name, year_month, media_name, plan_name, amount, memo, source)
select k.store_id, coalesce(k.brand_name,''), k.year_month, k.media_name, coalesce(nullif(p.key,''),'一式'), p.value::numeric, '', '移行'
  from public.kd_ad_monthly k, jsonb_each_text(k.plan_breakdown) p
 where k.plan_breakdown <> '{}'::jsonb and p.value::numeric > 0
on conflict do nothing;
insert into public.ad_costs (store_id, brand_name, year_month, media_name, plan_name, amount, memo, source)
select k.store_id, coalesce(k.brand_name,''), k.year_month, k.media_name, '一式', k.ad_cost, '', '移行'
  from public.kd_ad_monthly k
 where k.plan_breakdown = '{}'::jsonb and coalesce(k.ad_cost,0) > 0
on conflict do nothing;
insert into public.ad_effects (store_id, brand_name, year_month, media_name, access_count, net_groups, net_people, tel_count, total_groups, total_people, total_sales, acquisition_fee)
select k.store_id, coalesce(k.brand_name,''), k.year_month, k.media_name, k.access_count, k.net_groups, k.net_people, k.tel_count, k.total_groups, k.total_people, k.total_sales, k.acquisition_fee
  from public.kd_ad_monthly k
 where coalesce(k.access_count,0)<>0 or coalesce(k.net_groups,0)<>0 or coalesce(k.net_people,0)<>0 or coalesce(k.tel_count,0)<>0
    or coalesce(k.total_groups,0)<>0 or coalesce(k.total_people,0)<>0 or coalesce(k.total_sales,0)<>0 or coalesce(k.acquisition_fee,0)<>0
on conflict do nothing;
insert into public.ad_exclusions (store_id, year_month)
select distinct k.store_id, k.year_month from public.kd_ad_monthly k where k.pl_excluded
on conflict do nothing;

-- 店舗名（または看板名）→ store_id
create or replace function public._ad_store(p_name text) returns uuid language sql stable security definer set search_path to 'public' as $$
  select coalesce(
    (select id from public.stores where name = p_name limit 1),
    (select store_id from public.ad_costs where brand_name = p_name and p_name <> '' limit 1),
    (select store_id from public.ad_effects where brand_name = p_name and p_name <> '' limit 1))
$$;

-- 広告費の保存（期間一括・36か月まで）。cost<=0 は削除（GASと同じ。対象が1件も無ければエラー）
create or replace function public.ad_fee_save(p_store_name text, p_ym text, p_ym_to text, p_media text, p_plan text, p_cost numeric, p_memo text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store uuid; v_brand text; v_media text := left(trim(coalesce(p_media,'')),40); v_plan text := coalesce(nullif(left(trim(coalesce(p_plan,'')),40),''),'一式');
  v_f date; v_t date; v_n int; v_name text; v_cnt int; v_ym text;
begin
  if p_ym !~ '^\d{4}-\d{2}$' then raise exception '対象月が不正です'; end if;
  if v_media = '' then raise exception '媒体を入力してください'; end if;
  v_store := public._ad_store(p_store_name);
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  if not public._target_can_edit(v_store) then raise exception 'この店舗の広告費を編集する権限がありません'; end if;
  v_brand := case when exists (select 1 from public.stores where name = p_store_name) then '' else p_store_name end;
  v_f := (p_ym || '-01')::date; v_t := v_f;
  if coalesce(p_ym_to,'') <> '' then
    if p_ym_to !~ '^\d{4}-\d{2}$' then raise exception '終了月が不正です'; end if;
    v_t := (p_ym_to || '-01')::date;
  end if;
  v_n := (extract(year from v_t) - extract(year from v_f)) * 12 + (extract(month from v_t) - extract(month from v_f)) + 1;
  if v_n < 1 then raise exception '終了月が開始月より前です'; end if;
  if v_n > 36 then raise exception '期間一括は36ヶ月までです'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  if coalesce(p_cost,0) <= 0 then
    delete from public.ad_costs where store_id = v_store and brand_name = v_brand and media_name = v_media and plan_name = v_plan
       and year_month in (select to_char(v_f + (g || ' month')::interval, 'YYYY-MM') from generate_series(0, v_n - 1) g);
    get diagnostics v_cnt = row_count;
    if v_cnt = 0 then raise exception '削除対象（%×%×%）が見つかりません', p_store_name, v_media, v_plan; end if;
    return jsonb_build_object('ok', true, 'deleted', true, 'months', v_cnt);
  end if;
  for i in 0 .. v_n - 1 loop
    v_ym := to_char(v_f + (i || ' month')::interval, 'YYYY-MM');
    insert into public.ad_costs (store_id, brand_name, year_month, media_name, plan_name, amount, memo, source, updated_by, updated_by_name, updated_at)
    values (v_store, v_brand, v_ym, v_media, v_plan, p_cost, left(coalesce(p_memo,''),100), '手入力', auth.uid(), v_name, now())
    on conflict (store_id, brand_name, year_month, media_name, plan_name) do update
      set amount = excluded.amount, memo = excluded.memo,
          updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now();
  end loop;
  return jsonb_build_object('ok', true, 'months', v_n);
end $$;

-- 広告効果（売上など）の保存。全部空・0なら行を消す
create or replace function public.ad_sales_save(p_store_name text, p_ym text, p_media text, p_values jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store uuid; v_brand text; v_media text := left(trim(coalesce(p_media,'')),40); v_name text;
  a numeric; ng numeric; np numeric; tc numeric; tg numeric; tp numeric; ts numeric; fee numeric;
begin
  if p_ym !~ '^\d{4}-\d{2}$' then raise exception '対象月が不正です'; end if;
  if v_media = '' then raise exception '媒体を選択してください'; end if;
  v_store := public._ad_store(p_store_name);
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  if not public._target_can_edit(v_store) then raise exception 'この店舗の売上を編集する権限がありません'; end if;
  v_brand := case when exists (select 1 from public.stores where name = p_store_name) then '' else p_store_name end;
  a  := coalesce(nullif(regexp_replace(coalesce(p_values->>'access', p_values->>'アクセス数',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  ng := coalesce(nullif(regexp_replace(coalesce(p_values->>'netGrp', p_values->>'net_groups',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  np := coalesce(nullif(regexp_replace(coalesce(p_values->>'netPpl', p_values->>'net_people',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  tc := coalesce(nullif(regexp_replace(coalesce(p_values->>'tel', p_values->>'telCnt', p_values->>'tel_count',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  tg := coalesce(nullif(regexp_replace(coalesce(p_values->>'totGrp', p_values->>'total_groups',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  tp := coalesce(nullif(regexp_replace(coalesce(p_values->>'totPpl', p_values->>'total_people',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  ts := coalesce(nullif(regexp_replace(coalesce(p_values->>'totSales', p_values->>'total_sales',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  fee := coalesce(nullif(regexp_replace(coalesce(p_values->>'fee', p_values->>'acquisition_fee',''), '[,¥\s]', '', 'g'),'')::numeric, 0);
  select u.name into v_name from public.users u where u.id = auth.uid();
  if a=0 and ng=0 and np=0 and tc=0 and tg=0 and tp=0 and ts=0 and fee=0 then
    delete from public.ad_effects where store_id = v_store and brand_name = v_brand and year_month = p_ym and media_name = v_media;
    return jsonb_build_object('ok', true, 'deleted', true);
  end if;
  insert into public.ad_effects (store_id, brand_name, year_month, media_name, access_count, net_groups, net_people, tel_count, total_groups, total_people, total_sales, acquisition_fee, updated_by, updated_by_name, updated_at)
  values (v_store, v_brand, p_ym, v_media, a, ng, np, tc, tg, tp, ts, fee, auth.uid(), v_name, now())
  on conflict (store_id, brand_name, year_month, media_name) do update
    set access_count=excluded.access_count, net_groups=excluded.net_groups, net_people=excluded.net_people, tel_count=excluded.tel_count,
        total_groups=excluded.total_groups, total_people=excluded.total_people, total_sales=excluded.total_sales, acquisition_fee=excluded.acquisition_fee,
        updated_by=excluded.updated_by, updated_by_name=excluded.updated_by_name, updated_at=now();
  return jsonb_build_object('ok', true);
end $$;

-- 広告除外（店舗×月。PLの媒体販促費(自動)をゼロ扱いにする月）
create or replace function public.ad_exclude_set(p_store_name text, p_ym text, p_exclude boolean)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_store uuid; v_name text;
begin
  if p_ym !~ '^\d{4}-\d{2}$' then raise exception '対象月が不正です'; end if;
  v_store := public._ad_store(p_store_name);
  if v_store is null then raise exception '店舗が見つかりません'; end if;
  if not public._target_can_edit(v_store) then raise exception 'この店舗の設定を編集する権限がありません'; end if;
  select u.name into v_name from public.users u where u.id = auth.uid();
  if p_exclude then
    insert into public.ad_exclusions (store_id, year_month, updated_by, updated_by_name) values (v_store, p_ym, auth.uid(), v_name)
      on conflict (store_id, year_month) do update set updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = now();
  else
    delete from public.ad_exclusions where store_id = v_store and year_month = p_ym;
  end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public._ad_store(text), public.ad_fee_save(text,text,text,text,text,numeric,text), public.ad_sales_save(text,text,text,jsonb), public.ad_exclude_set(text,text,boolean) from public, anon;
grant execute on function public.ad_fee_save(text,text,text,text,text,numeric,text), public.ad_sales_save(text,text,text,jsonb), public.ad_exclude_set(text,text,boolean) to authenticated;
select public.ns_rt_attach('public.ad_costs', 'ns:pl');
select public.ns_rt_attach('public.ad_effects', 'ns:pl');
select public.ns_rt_attach('public.ad_exclusions', 'ns:pl');
