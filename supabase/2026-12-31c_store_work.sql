-- 店の iPad の仕事（2026-12-31 社長）: 営業前の準備・衛生の記録・清掃・閉店の準備・故障の報告・本部からのお願い
-- 今の店舗チェック（checklist_*）には触らない。あちらは項目に時刻を入れると、全店・全項目の期限切れが本部へ1件ずつ飛ぶため。
-- 記録（stw_records・stw_closes・stw_request_log・stw_fault_log）は評価にも使うので消さない。直したときは undone_at を付けて、新しい行を足す。
-- 読み書きは Edge Function store-work（service_role）だけ。何度流しても同じ結果。戻し: 2026-12-31c_store_work_rollback.sql
begin;
create table if not exists public.stw_stores (           -- 始めたお店だけ
  store_id uuid primary key references public.stores(id),
  started_on date not null default current_date
);
create table if not exists public.stw_lists (
  id uuid primary key default gen_random_uuid(),
  key text not null unique check (key ~ '^[a-z]{2,20}$'),
  name text not null check (char_length(name) between 1 and 20),
  note text not null default '',
  sort int not null default 0,
  is_active boolean not null default true
);
create table if not exists public.stw_due (              -- 締切。営業日の 0:00 からの分（翌 0:20 = 1460）。店ごと
  list_id uuid not null references public.stw_lists(id),
  store_id uuid not null references public.stores(id),
  due_min int not null check (due_min between 300 and 1739),
  due_min_we int check (due_min_we between 300 and 1739), -- 土日
  primary key (list_id, store_id)
);
create table if not exists public.stw_items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.stw_lists(id),
  store_id uuid references public.stores(id),             -- null = 全店共通
  label text not null check (char_length(label) between 1 and 40),
  kind text not null check (kind in ('check','photo','temp','ask','health')),
  note text not null default '' check (char_length(note) <= 60),
  max_temp numeric(4,1),
  days int[],                                             -- 出す曜日（0=日〜6=土）。null = 毎日
  sort int not null default 0,
  is_active boolean not null default true,
  check ((kind = 'temp') = (max_temp is not null))
);
create unique index if not exists stw_items_uq on public.stw_items (list_id, coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), label);

create table if not exists public.stw_records (
  id uuid primary key,
  item_id uuid not null references public.stw_items(id),
  store_id uuid not null references public.stores(id),
  work_date date not null,                                -- 営業日（朝5時で切り替わる）
  label text not null,                                    -- そのときの項目の名前（後で変えても、記録は変わらない）
  result text not null check (result in ('ok','ng','skip')),
  temp numeric(4,1),
  fix text not null default '' check (char_length(fix) <= 60), -- 問題があったときにしたこと・できない理由
  photo text,
  late boolean not null default false,
  by_user uuid not null references public.users(id),
  device_id uuid references public.flr_devices(id),       -- null = 本人のログイン
  at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid references public.users(id)
);
create unique index if not exists stw_records_uq on public.stw_records (store_id, work_date, item_id) where undone_at is null;
create index if not exists stw_records_user_ix on public.stw_records (by_user, work_date);
create table if not exists public.stw_closes (            -- 「終わりにする」
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.stw_lists(id),
  store_id uuid not null references public.stores(id),
  work_date date not null,
  late boolean not null default false,
  by_user uuid not null references public.users(id),
  device_id uuid references public.flr_devices(id),
  at timestamptz not null default now(),
  undone_at timestamptz
);
create unique index if not exists stw_closes_uq on public.stw_closes (store_id, work_date, list_id) where undone_at is null;

create table if not exists public.stw_faults (
  id uuid primary key,
  store_id uuid not null references public.stores(id),
  place text not null check (char_length(place) between 1 and 40),
  memo text not null default '' check (char_length(memo) <= 200),
  stops boolean not null,                                 -- 営業に困る
  photo text not null,
  status text not null default 'new' check (status in ('new','arranging','fixed')),
  by_user uuid not null references public.users(id),
  device_id uuid references public.flr_devices(id),
  at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists stw_faults_ix on public.stw_faults (store_id, status);
create table if not exists public.stw_fault_log (
  id bigint generated always as identity primary key,
  fault_id uuid not null references public.stw_faults(id),
  status text not null, by_user uuid references public.users(id), at timestamptz not null default now()
);

create table if not exists public.stw_requests (          -- 本部からのお願い
  id uuid primary key default gen_random_uuid(),
  send_id uuid not null,                                  -- 1回の送信（何店に送っても同じ番号）
  store_id uuid not null references public.stores(id),
  title text not null check (char_length(title) between 1 and 120),
  need_photo boolean not null,
  urgent boolean not null default false,
  due_on date,
  photo text,                                             -- 本部が見せる写真
  status text not null default 'open' check (status in ('open','done','again','ok','cancelled')),
  reply_photo text, reply_note text not null default '' check (char_length(reply_note) <= 200),
  done_by uuid references public.users(id), done_at timestamptz,
  again_note text not null default '' check (char_length(again_note) <= 200),
  source text not null default 'portal' check (source in ('portal','slack')),
  created_by uuid not null references public.users(id), created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (send_id, store_id)
);
create index if not exists stw_requests_ix on public.stw_requests (store_id, status);
create table if not exists public.stw_request_log (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.stw_requests(id),
  action text not null, note text not null default '', photo text,
  by_user uuid references public.users(id), device_id uuid references public.flr_devices(id), at timestamptz not null default now()
);

create table if not exists public.stw_pins (              -- 自分だけの4けた。中身は鍵つきのハッシュ
  user_id uuid primary key references public.users(id) on delete cascade,
  pin_hash text not null, fails int not null default 0, locked_until timestamptz,
  set_at timestamptz not null default now(), set_device uuid references public.flr_devices(id)
);
-- 番号を確かめる。p_new = はじめて決める。5回続けて違うと10分止める。ok / made / none / has / bad / locked
create or replace function public.stw_pin(p_user uuid, p_hash text, p_new boolean, p_device uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.stw_pins;
begin
  if p_new then
    insert into stw_pins (user_id, pin_hash, set_device) values (p_user, p_hash, p_device) on conflict do nothing;
    return case when found then 'made' else 'has' end;
  end if;
  select * into r from stw_pins where user_id = p_user for update;
  if not found then return 'none'; end if;
  if r.locked_until > now() then return 'locked'; end if;
  if r.pin_hash = p_hash then update stw_pins set fails = 0, locked_until = null where user_id = p_user; return 'ok'; end if;
  update stw_pins set fails = case when r.fails >= 4 then 0 else r.fails + 1 end,
    locked_until = case when r.fails >= 4 then now() + interval '10 minutes' end where user_id = p_user;
  return case when r.fails >= 4 then 'locked' else 'bad' end;
end $$;
revoke all on function public.stw_pin(uuid,text,boolean,uuid) from public, anon, authenticated;
grant execute on function public.stw_pin(uuid,text,boolean,uuid) to service_role;

do $$
declare t text;
begin
  foreach t in array array['stw_stores','stw_lists','stw_due','stw_items','stw_records','stw_closes','stw_faults','stw_fault_log','stw_requests','stw_request_log','stw_pins'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
    insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
    values (t, 'corp', 'none', 'excluded', '店の iPad の仕事。service_role だけが読み書き。見える店の判定は Edge Function store-work') on conflict (table_name) do nothing;
  end loop;
end $$;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('store-work', 'store-work', false, 5242880, array['image/jpeg']) on conflict (id) do nothing;

insert into public.stw_lists (key, name, note, sort) values
 ('open', '営業前の準備', '', 1),
 ('hygiene', '衛生の記録', 'HACCP（食べ物の安全を守るための記録）です。実際に測った数字を入れてください。', 2),
 ('clean', '清掃', '', 3), ('close', '閉店の準備', '', 4)
on conflict (key) do nothing;
-- はじめの項目（仮。社長に見せた見本と同じ）。1つでも入っていたら足さない
insert into public.stw_items (list_id, label, kind, note, max_temp, days, sort)
select l.id, v.label, v.kind, v.note, v.max_temp, v.days, v.sort from (values
 ('open','照明・看板をつけた','check','',null::numeric,null::int[],1),('open','客席を整えた','photo','卓上の調味料・箸・メニューまで写す',null,null,2),
 ('open','予約の席を確かめた','check','',null,null,3),('open','おしぼり・取り皿を補充した','check','',null,null,4),
 ('open','レジのお金を確かめた','check','',null,null,5),('open','入口を整えた','photo','外から見た入口を写す',null,null,6),
 ('hygiene','冷蔵庫 1','temp','10℃以下',10,null,1),('hygiene','冷蔵庫 2','temp','10℃以下',10,null,2),('hygiene','冷凍庫','temp','−15℃以下',-15,null,3),
 ('hygiene','届いた食材の状態','ask','におい・包装・温度・期限',null,null,4),('hygiene','働く人の体調・手の傷','health','吐き気・下痢・熱・手の傷がないか',null,null,5),
 ('hygiene','手洗いの石けん・消毒液','ask','切れていないか',null,null,6),
 ('clean','トイレ','photo','便器と床が入るように写す',null,null,1),('clean','客席・床','photo','奥から入口に向けて写す',null,null,2),
 ('clean','厨房の床・排水溝','photo','ふたを開けて写す',null,null,3),('clean','まな板・包丁の消毒','check','',null,null,4),
 ('clean','グリストラップ','check','木曜日の分',null,array[4],5),
 ('close','火の元・ガスの元栓を閉めた','photo','元栓を写す',null,null,1),('close','冷蔵庫・冷凍庫が閉まっている','check','',null,null,2),
 ('close','食材にふた・日付をつけた','check','',null,null,3),('close','空調・照明を消した','check','',null,null,4),
 ('close','レジを締めた','check','',null,null,5),('close','戸締まりをした','check','',null,null,6)
) v(k,label,kind,note,max_temp,days,sort) join public.stw_lists l on l.key = v.k
where not exists (select 1 from public.stw_items);
-- 最初は鳥一代 本店だけ（営業: 平日 11:30〜・土日 13:00〜、閉店 24:00）
insert into public.stw_stores (store_id) values ('bee9f74a-2079-4cf1-87d6-eb758e193d33') on conflict do nothing;
insert into public.stw_due (list_id, store_id, due_min, due_min_we)
select l.id, 'bee9f74a-2079-4cf1-87d6-eb758e193d33', v.a, v.b from (values ('open',680,770),('hygiene',680,770),('clean',1460,null),('close',1480,null)) v(k,a,b)
join public.stw_lists l on l.key = v.k on conflict do nothing;
commit;
