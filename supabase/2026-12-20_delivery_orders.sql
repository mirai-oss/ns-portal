-- Uber Eats の注文1件1行を Supabase に直接ためる表（2026-12-20）。
--
-- 【理由】社長指示「スプレッドシートを使わない」。ロケットナウは BigQuery(sales.stg_delivery_order)→GAS(スプレッドシート付き Apps Script)→
--   keiei-kd-refresh→kd_delivery_daily の順だったが、Uber Eats はこの GAS を通さず、
--   ns-daily-import（Mac mini）→ この表 → keiei-kd-refresh(op=delivery_daily) が日次集計して kd_delivery_daily へ、の順にする。
--   週ごとの入金（支払い参照ID・支払日）も持つので、入金予定・銀行入金の自動照合の元データにもなる。
-- 【影響】新規テーブルの追加のみ。既存テーブル・既存ジョブに影響なし（読むのは keiei-kd-refresh だけ）。
-- 【金額】税込（円）。sales=売上（税込）／coupon_store=店負担オファー（税込）／payout_expected=合計支払い額（税込）／fee_total=売上−オファー−支払い額。
-- 【rollback】 drop table if exists public.delivery_orders;

create table if not exists public.delivery_orders (
  id uuid primary key default gen_random_uuid(),
  channel text not null,                          -- 'ubereats'（将来、他チャネルも置ける）
  order_no text not null,                         -- チャネル側の注文ID
  txn_type text not null,                         -- 'PAY'（売上）/ 'CANCEL'（払い戻し・マイナス）
  txn_date date not null,                         -- 注文日
  txn_at timestamp not null,                      -- 注文の受付日時（日本時間・タイムゾーンなし）
  store_id uuid not null references public.stores (id),
  channel_store_id text,                          -- チャネル側の店舗ID（Uber Eats は店舗の UUID）
  sales numeric not null default 0,
  coupon_store numeric not null default 0,
  fee_total numeric not null default 0,
  payout_expected numeric not null default 0,
  payout_ref text,                                -- 支払い参照ID（週ごとの入金のまとまり）。未払いの間は空
  payout_date date,                               -- 支払日（入金手続き日）。未払いの間は空
  is_settled boolean not null default true,
  source_file text,
  imported_at timestamptz not null default now()
);
create unique index if not exists delivery_orders_unique on public.delivery_orders (channel, order_no, txn_type);
create index if not exists delivery_orders_date_idx on public.delivery_orders (channel, txn_date, store_id);
create index if not exists delivery_orders_payout_idx on public.delivery_orders (channel, payout_ref) where payout_ref is not null;

-- RLS: 有効にして方針は作らない＝service_role（ns-daily-import・Edge Function）だけが読み書きできる（注文単位の明細は画面に直接出さない）。
alter table public.delivery_orders enable row level security;
