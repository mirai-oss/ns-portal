-- 集客 第2段②（2026-12-23）: 広告管理の自動取得と、媒体の一覧
-- 2026-12-23b_shukyaku_brands_links.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-23c_shukyaku_media_rollback.sql
-- 新しい表と関数を足すだけ（今ある表の中身・経営ダッシュボードの集計は変えない）。
-- 読み書きは Edge Function shukyaku-ads（service_role）だけ（RLS有効・ポリシーなし）。
begin;

create table if not exists public.shukyaku_media (
  id uuid primary key default gen_random_uuid(),
  corporation_id uuid references public.corporations(id),   -- null = 全法人共通
  name text not null check (length(btrim(name)) between 1 and 40),
  kind text not null default 'other' check (kind in ('gourmet','map','sns','ad','agency','other')),
  connect text not null default 'none' check (connect in ('oauth','password','none')),
  has_net_reservation boolean not null default false,
  sort_order int not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (corporation_id, name)
);

create table if not exists public.shukyaku_media_alias (
  id uuid primary key default gen_random_uuid(),
  media_id uuid references public.shukyaku_media(id) on delete cascade,  -- null = 媒体ではない受付（電話・ウォークインなど）
  source text not null check (source in ('pl','ad','rsv_tabelog','rsv_dinii')),
  raw text not null,
  brand_name_hint text not null default '',   -- 台帳の受付名が看板を示すとき（shukyaku_brands.name）
  channel_kind text check (channel_kind in ('net','tel','walkin','other')),
  created_at timestamptz not null default now(),
  unique (source, raw),
  check (media_id is not null or channel_kind in ('tel','walkin','other'))
);

-- 請求書の費用を、どの看板の分か人が選んだ記録
create table if not exists public.shukyaku_pl_brand (
  pl_entry_id uuid primary key references public.pl_entries(id) on delete cascade,
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  updated_by uuid references public.users(id),
  updated_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['shukyaku_media','shukyaku_media_alias','shukyaku_pl_brand'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- ---- 媒体の初期データ（全法人共通）----
insert into public.shukyaku_media (name, kind, connect, has_net_reservation, sort_order) values
  ('食べログ','gourmet','password',true,10), ('ホットペッパー','gourmet','password',true,20), ('ぐるなび','gourmet','password',true,30),
  ('Retty','gourmet','password',true,40), ('一休','gourmet','password',true,50),
  ('Googleマップ','map','oauth',true,60), ('Google広告','ad','oauth',false,70),
  ('Instagram','sns','oauth',false,80), ('TikTok','sns','oauth',false,90), ('LINE','sns','oauth',false,100),
  ('LP（自社サイト）','other','none',true,110),
  ('TLマーケティング','agency','none',false,120), ('JAPAN SELECT','agency','none',false,130), ('TAGZ','agency','none',false,140),
  ('A.P.D','agency','none',false,150), ('MEO','ad','none',false,160), ('レビュアー派遣','other','none',false,170), ('その他','other','none',true,999)
on conflict (corporation_id, name) do nothing;

-- ---- 実際のデータにある名前 → 媒体 ----
-- 意味を確認中の受付名（TL・うおTL・黒TL・Ring-style・いちご屋・リピーター）は、あえて入れない（画面に「未分類」で出る）
insert into public.shukyaku_media_alias (source, raw, media_id, brand_name_hint, channel_kind)
select v.source, v.raw, m.id, v.hint, v.kind
  from (values
    ('pl','食べログ','食べログ','',null), ('pl','リクルート/ホットペッパー','ホットペッパー','',null), ('pl','ぐるなび','ぐるなび','',null),
    ('pl','JAPAN SELECT','JAPAN SELECT','',null), ('pl','JAPANSELECT','JAPAN SELECT','',null), ('pl','TAGZ','TAGZ','',null),
    ('pl','RETTY','Retty','',null), ('pl','Retty','Retty','',null), ('pl','TLマーケティング','TLマーケティング','',null),
    ('pl','株式会社A.P.D','A.P.D','',null),
    ('ad','食べログ','食べログ','',null), ('ad','ホットペッパー','ホットペッパー','',null), ('ad','ぐるなび','ぐるなび','',null),
    ('ad','Retty','Retty','',null), ('ad','Google広告','Google広告','',null), ('ad','LP','LP（自社サイト）','',null),
    ('ad','MEO','MEO','',null), ('ad','TLマーケティング','TLマーケティング','',null), ('ad','レビュアー派遣','レビュアー派遣','',null),
    ('ad','その他','その他','',null),
    ('rsv_tabelog','食べログネット予約','食べログ','','net'), ('rsv_tabelog','食べログネット予約（インバウンド）','食べログ','','net'),
    ('rsv_tabelog','食べログネット予約（LINE）','食べログ','','net'), ('rsv_tabelog','食べログネット予約（Wechat）','食べログ','','net'),
    ('rsv_tabelog','食べログネット予約（美団・大衆点評）','食べログ','','net'), ('rsv_tabelog','HOT PEPPERグルメネット予約','ホットペッパー','','net'),
    ('rsv_tabelog','ぐるなびネット予約','ぐるなび','','net'), ('rsv_tabelog','他サイトネット予約','その他','','net'),
    ('rsv_tabelog','ネット予約フォーム','LP（自社サイト）','','net'), ('rsv_tabelog','一休.comレストランネット予約','一休','','net'),
    ('rsv_tabelog','OZレストランネット予約','その他','','net'), ('rsv_tabelog','Yahoo!ダイニングネット予約','その他','','net'),
    ('rsv_tabelog','OMAKASEネット予約','その他','','net'), ('rsv_tabelog','食べログ電話予約','食べログ','','tel'),
    ('rsv_tabelog','他サイト電話予約','その他','','tel'), ('rsv_tabelog','電話予約',null,'','tel'),
    ('rsv_tabelog','ウォークイン',null,'','walkin'), ('rsv_tabelog','その他',null,'','other'),
    ('rsv_dinii','食べログ','食べログ','','net'), ('rsv_dinii','ホットペッパー','ホットペッパー','','net'), ('rsv_dinii','ぐるなび','ぐるなび','','net'),
    ('rsv_dinii','レッティ','Retty','','net'), ('rsv_dinii','グーグル','Googleマップ','','net'),
    ('rsv_dinii','黒HP','ホットペッパー','黒霧屋','net'), ('rsv_dinii','黒GN','ぐるなび','黒霧屋','net'),
    ('rsv_dinii','うおHP','ホットペッパー','うお蔵','net'), ('rsv_dinii','うおGN','ぐるなび','うお蔵','net'),
    ('rsv_dinii','うおRetty','Retty','うお蔵','net'), ('rsv_dinii','彩LP','LP（自社サイト）','彩','net'),
    ('rsv_dinii','ウォークイン',null,'','walkin')
  ) v(source, raw, media, hint, kind)
  left join public.shukyaku_media m on m.corporation_id is null and m.name = v.media
on conflict (source, raw) do nothing;

-- ---- 集計（画面が使う数だけをまとめて返す。予約の明細・氏名は返さない）----
create or replace function public.shukyaku_ads_month(p_store_ids uuid[], p_from text, p_to text)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    -- 費用（自動）: PLの広告宣伝費のうち「自動｜…」だけ
    'pl', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'ym', p.year_month, 'store_id', p.store_id, 'source', p.source,
              'raw', coalesce(p.sub_item, ''), 'amount', p.amount, 'brand_id', b.brand_id))
            from pl_entries p left join shukyaku_pl_brand b on b.pl_entry_id = p.id
           where p.item = '広告宣伝費' and p.deleted_at is null and p.source like '自動｜%'
             and p.store_id = any(p_store_ids) and p.year_month between p_from and p_to), '[]'::jsonb),
    'ad', coalesce((select jsonb_agg(to_jsonb(x)) from (
          select year_month as ym, store_id, brand_name, media_name as raw, source, sum(amount) as amount
            from ad_costs where store_id = any(p_store_ids) and year_month between p_from and p_to
           group by 1,2,3,4,5) x), '[]'::jsonb),
    'effects', coalesce((select jsonb_agg(to_jsonb(x)) from (
          select year_month as ym, store_id, brand_name, media_name as raw, access_count, net_groups, net_people, tel_count
            from ad_effects where store_id = any(p_store_ids) and year_month between p_from and p_to) x), '[]'::jsonb),
    'rsv', coalesce((select jsonb_agg(to_jsonb(x)) from (
          select to_char(visit_date, 'YYYY-MM') as ym, store_id, source, coalesce(store_account, '') as account,
                 btrim(coalesce(channel_raw, '')) as raw, coalesce(status_normalized, '') like 'cancelled%' as cancelled,
                 count(*) as groups, coalesce(sum(party_size), 0) as people
            from rsv_reservations
           where store_id = any(p_store_ids)
             and visit_date >= (p_from || '-01')::date and visit_date < ((p_to || '-01')::date + interval '1 month')::date
           group by 1,2,3,4,5,6) x), '[]'::jsonb),
    -- 予約帳がいつから入っているか（期間の外も見る）
    'books', coalesce((select jsonb_agg(to_jsonb(x)) from (
          select store_id, source, coalesce(store_account, '') as account, min(visit_date) as first_visit
            from rsv_reservations where store_id = any(p_store_ids) group by 1,2,3) x), '[]'::jsonb),
    'excluded', coalesce((select jsonb_agg(jsonb_build_object('ym', year_month, 'store_id', store_id))
            from ad_exclusions where store_id = any(p_store_ids) and year_month between p_from and p_to), '[]'::jsonb)
  )
$$;
revoke all on function public.shukyaku_ads_month(uuid[], text, text) from public, anon, authenticated;
grant execute on function public.shukyaku_ads_month(uuid[], text, text) to service_role;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
select v.t, 'corp', v.k, 'excluded', '集客。service_role だけが読み書き。見える法人・店の判定は Edge Function shukyaku-ads'
  from (values ('shukyaku_media','corporation_id'), ('shukyaku_media_alias','none'), ('shukyaku_pl_brand','none')) v(t, k)
on conflict (table_name) do nothing;

commit;
