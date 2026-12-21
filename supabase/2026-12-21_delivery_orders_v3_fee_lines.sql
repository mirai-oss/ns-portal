-- Uber Eats の「広告費用」「広告のクレジット」など、注文番号の無い支払い行を delivery_orders に txn_type='FEE' で入れるための変更（2026-12-21・社長指示「手数料は仕訳で分ける」）。
--
-- 【内容】ビュー delivery_orders_v から txn_type='FEE' を除くだけ。FEE の行は売上0なので、除かないとダッシュボードの注文件数・注文一覧に「0円の注文」が混ざる。
--         週の入金予定（ns-daily-import ubereats-settlement）はビューではなく表を読むので、FEE の行も支払額に入る。
-- 【影響】いまの表に FEE の行は無いため、適用した時点の集計結果は変わらない。列は変えないので keiei-kd-refresh・keiei-api-dashboard-summary はそのまま。
-- 【順番】この SQL を先に適用してから、ns-daily-import の FEE 行の取込を入れる。
-- 【rollback】2026-12-21_delivery_orders_v3_fee_lines_ROLLBACK.sql

create or replace view public.delivery_orders_v as
select o.id, o.channel, o.store_id, o.txn_date as biz_date, coalesce(d.txn_at, o.txn_at) as txn_at, o.txn_type, o.order_no, o.items_text, o.sales
from public.delivery_orders o
left join (select channel, order_no, min(txn_at) as txn_at from public.delivery_orders where not is_settled group by channel, order_no) d
  on o.is_settled and d.channel = o.channel and d.order_no = o.order_no
where o.txn_type <> 'FEE'
  and (o.is_settled
   or not exists (select 1 from public.delivery_orders s
                  where s.is_settled and s.store_id = o.store_id and s.channel = o.channel and s.txn_type <> 'FEE'
                    and to_char(s.txn_date, 'YYYY-MM') = to_char(o.txn_date, 'YYYY-MM')));

revoke all on public.delivery_orders_v from public, anon, authenticated;
grant select on public.delivery_orders_v to service_role;
