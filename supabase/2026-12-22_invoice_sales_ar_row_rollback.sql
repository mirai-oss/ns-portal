-- 3_本番用 を元に戻す。トリガーと関数を外す。できた入金予定表の行は、必要なら下の行で消す（linked_invoice_id が売上の請求書で source_table が seisan_sales_issue のものだけ）。
begin;
drop trigger if exists trg_invoice_sales_ar_row on public.invoices;
drop function if exists public.invoice_sales_ar_row();
-- できた行を消す場合だけ、次の行の先頭の -- を外す（入金の突き合わせ済み(ar_deposits)がある行は消さないこと）:
-- delete from public.ar_receivables a where a.source_table = 'seisan_sales_issue' and not exists (select 1 from public.ar_deposits d where d.receivable_id = a.id) and not exists (select 1 from public.ar_matching m where m.receivable_id = a.id);
commit;
