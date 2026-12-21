-- 2026-12-21_delivery_orders_v3_fee_lines.sql を元に戻す（ビューを v2 の定義にする）。FEE の行が入っている場合は、先に delete from public.delivery_orders where txn_type='FEE'; を実行する。
create or replace view public.delivery_orders_v as
select o.id, o.channel, o.store_id, o.txn_date as biz_date, coalesce(d.txn_at, o.txn_at) as txn_at, o.txn_type, o.order_no, o.items_text, o.sales
from public.delivery_orders o
left join (select channel, order_no, min(txn_at) as txn_at from public.delivery_orders where not is_settled group by channel, order_no) d
  on o.is_settled and d.channel = o.channel and d.order_no = o.order_no
where o.is_settled
   or not exists (select 1 from public.delivery_orders s
                  where s.is_settled and s.store_id = o.store_id and s.channel = o.channel
                    and to_char(s.txn_date, 'YYYY-MM') = to_char(o.txn_date, 'YYYY-MM'));

revoke all on public.delivery_orders_v from public, anon, authenticated;
grant select on public.delivery_orders_v to service_role;
