-- ロケットナウも Supabase 直接にする準備（2026-12-21・社長指示「スプレッドシートを使わない」第2弾）。
--
-- 【理由】ロケットナウは BigQuery(sales.stg_delivery_order)→GAS(スプレッドシート付き)→keiei-kd-refresh だった。Uber Eats と同じ delivery_orders に
--   ロケットナウの注文も直接入れ、日別集計・注文明細（デリバリー分析タブ）とも Supabase から作る。
-- 【内容】
--   1) delivery_orders に列を足す（注文内容・消費税・手数料割引）。
--   2) 重複判定キーを BigQuery の MERGE と同じ (channel, order_no, txn_type, txn_at) に変更（日次速報と月次確定は取引日時が違うので別行で共存する）。
--   3) delivery_orders_upsert(jsonb) … 上書き保存。is_settled は「一度でも確定なら確定のまま」（BigQuery の MERGE と同じ）。
--   4) delivery_orders_v … 月次確定（is_settled=true）がある「店舗×媒体×月」は日次速報を使わず確定行だけにする（2026-10-13 社長指示の規則と同じ）。
--      確定行の時刻は、同じ注文番号の日次速報の取引日時を使う（月次の取引日時は時刻が正しくないため）。
--   5) delivery_daily_agg(date) … 上のビューから 店舗×日×媒体 に集計（keiei-kd-refresh が使う）。
-- 【影響】delivery_orders は Uber Eats 用に作ったばかり（読むのは keiei-kd-refresh だけ）。既存のほかのテーブル・ジョブに影響なし。
-- 【権限】注文明細は画面に直接出さない。ビュー・関数は service_role だけが使える（anon/authenticated から取り上げる）。
-- 【rollback】 drop function delivery_daily_agg(date); drop view delivery_orders_v; drop function delivery_orders_upsert(jsonb);
--             drop index delivery_orders_unique4; create unique index delivery_orders_unique on delivery_orders (channel, order_no, txn_type);
--             alter table delivery_orders drop column items_text, drop column tax, drop column fee_discount;

alter table public.delivery_orders add column if not exists items_text text;
alter table public.delivery_orders add column if not exists tax numeric not null default 0;
alter table public.delivery_orders add column if not exists fee_discount numeric not null default 0;

create unique index if not exists delivery_orders_unique4 on public.delivery_orders (channel, order_no, txn_type, txn_at);
drop index if exists public.delivery_orders_unique;

create or replace function public.delivery_orders_upsert(p_rows jsonb)
returns integer
language plpgsql security invoker set search_path = public as $$
declare n integer;
begin
  insert into public.delivery_orders as t (channel, order_no, txn_type, txn_date, txn_at, store_id, channel_store_id, items_text,
      sales, coupon_store, fee_total, tax, fee_discount, payout_expected, payout_ref, payout_date, is_settled, source_file, imported_at)
  select x.channel, x.order_no, x.txn_type, x.txn_date, x.txn_at, x.store_id, x.channel_store_id, x.items_text,
      coalesce(x.sales, 0), coalesce(x.coupon_store, 0), coalesce(x.fee_total, 0), coalesce(x.tax, 0), coalesce(x.fee_discount, 0),
      coalesce(x.payout_expected, 0), x.payout_ref, x.payout_date, coalesce(x.is_settled, true), x.source_file, coalesce(x.imported_at, now())
  from jsonb_to_recordset(p_rows) as x(channel text, order_no text, txn_type text, txn_date date, txn_at timestamp, store_id uuid, channel_store_id text,
      items_text text, sales numeric, coupon_store numeric, fee_total numeric, tax numeric, fee_discount numeric, payout_expected numeric,
      payout_ref text, payout_date date, is_settled boolean, source_file text, imported_at timestamptz)
  on conflict (channel, order_no, txn_type, txn_at) do update set
      store_id = excluded.store_id, channel_store_id = excluded.channel_store_id, txn_date = excluded.txn_date,
      items_text = coalesce(nullif(excluded.items_text, ''), t.items_text), sales = excluded.sales, coupon_store = excluded.coupon_store,
      fee_total = excluded.fee_total, tax = excluded.tax, fee_discount = excluded.fee_discount, payout_expected = excluded.payout_expected,
      payout_ref = coalesce(excluded.payout_ref, t.payout_ref), payout_date = coalesce(excluded.payout_date, t.payout_date),
      is_settled = (t.is_settled or excluded.is_settled), source_file = excluded.source_file, imported_at = excluded.imported_at;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace view public.delivery_orders_v as
select o.id, o.channel, o.store_id, o.txn_date as biz_date, coalesce(d.txn_at, o.txn_at) as txn_at, o.txn_type, o.order_no, o.items_text, o.sales
from public.delivery_orders o
left join (select channel, order_no, min(txn_at) as txn_at from public.delivery_orders where not is_settled group by channel, order_no) d
  on o.is_settled and d.channel = o.channel and d.order_no = o.order_no
where o.is_settled
   or not exists (select 1 from public.delivery_orders s
                  where s.is_settled and s.store_id = o.store_id and s.channel = o.channel
                    and to_char(s.txn_date, 'YYYY-MM') = to_char(o.txn_date, 'YYYY-MM'));

create or replace function public.delivery_daily_agg(p_from date)
returns table (store_id uuid, biz_date date, channel text, orders bigint, net_sales numeric)
language sql stable security invoker set search_path = public as $$
  select v.store_id, v.biz_date, v.channel, count(distinct v.order_no), sum(v.sales)
  from public.delivery_orders_v v where v.biz_date >= p_from group by v.store_id, v.biz_date, v.channel
$$;

revoke all on public.delivery_orders_v from public, anon, authenticated;
grant select on public.delivery_orders_v to service_role;
revoke all on function public.delivery_orders_upsert(jsonb) from public, anon, authenticated;
grant execute on function public.delivery_orders_upsert(jsonb) to service_role;
revoke all on function public.delivery_daily_agg(date) from public, anon, authenticated;
grant execute on function public.delivery_daily_agg(date) to service_role;
