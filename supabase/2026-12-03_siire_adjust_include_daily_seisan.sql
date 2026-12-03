-- 2026-12-03: 仕入高の置き換えに、日次取込の仕入がある精算書ルートの店舗（黒霧屋 新横浜）を含める。
-- 理由: PLの原価＝日次取込＋明細。黒霧屋の請求書の仕入高は精算書へも入るが、PLへの精算書同期ではインフォマート分を取り込まないようにしたため、請求書との差はこの調整行で反映する。
-- rollback: supabase/2026-10-14_siire_adjust.sql の siire_adjust_preview を再実行。
CREATE OR REPLACE FUNCTION public.siire_adjust_preview(p_ym text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare v_stores jsonb; v_gate jsonb;
begin
  if p_ym !~ '^\d{4}-(0[1-9]|1[0-2])$' then raise exception '年月は YYYY-MM で指定してください'; end if;
  if not invoice_can_access() then raise exception '権限がありません'; end if;
  with inv as (
    select i.id, i.mf_journal_id, i.journal_draft, i.checks, i.vendor_name
    from invoices i
    where i.intake_source = 'infomart' and i.invoice_status <> 'cancelled'
      and to_char(coalesce(i.target_year_month, (i.journal_draft->>'transaction_date')::date), 'YYYY-MM') = p_ym
  ), lines as (
    select inv.id, (dl->>'store_id')::uuid as store_id, dl->'debit' as d,
           coalesce((select r->>'route' from jsonb_array_elements(coalesce(inv.checks->'routes','[]'::jsonb)) r where r->>'store_id' = dl->>'store_id' limit 1), 'pl') as route
    from inv, jsonb_array_elements(coalesce(inv.journal_draft->'debit_lines','[]'::jsonb)) dl
    where inv.mf_journal_id is not null and (dl->'debit'->>'account') = '仕入高' and dl->>'store_id' is not null
  ), p as (
    select store_id, count(distinct id) n,
           sum(round(coalesce((d->>'net_amount')::numeric,
                 (d->>'amount')::numeric - floor((d->>'amount')::numeric * coalesce((d->'tax'->>'rate')::numeric,0) / (100 + coalesce((d->'tax'->>'rate')::numeric,0)))))) total
    from lines where route <> 'seisan'
      or exists (select 1 from kd_pl_monthly_summary k where k.store_id = lines.store_id and k.year_month = p_ym and k.cost_auto > 0)  -- 2026-12-03: 日次取込の仕入がある精算書ルートの店舗（黒霧屋 新横浜）も置き換えの対象
    group by store_id
  ), s as (
    select store_id, cost_auto from kd_pl_monthly_summary where year_month = p_ym and store_id is not null
  ), e as (
    select store_id, sum(amount) cur from pl_entries where source = '自動｜仕入高差額調整' and year_month = p_ym and deleted_at is null group by store_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'store_id', st.id, 'store_name', st.name, 'invoice_count', p.n, 'invoice_total', p.total,
      'siire', s.cost_auto, 'siire_missing', s.cost_auto is null,
      'adjust', p.total - coalesce(s.cost_auto, 0), 'applied', coalesce(e.cur, 0)) order by st.sort_order), '[]'::jsonb)
    into v_stores
  from p join stores st on st.id = p.store_id left join s on s.store_id = p.store_id left join e on e.store_id = p.store_id;

  select jsonb_build_object(
    'invoice_total_count', count(*),
    'registered_count', count(*) filter (where mf_journal_id is not null),
    'pending', coalesce(jsonb_agg(jsonb_build_object('id', id, 'vendor', vendor_name)) filter (where mf_journal_id is null), '[]'::jsonb))
    into v_gate
  from invoices i
  where i.intake_source = 'infomart' and i.invoice_status <> 'cancelled'
    and to_char(coalesce(i.target_year_month, (i.journal_draft->>'transaction_date')::date), 'YYYY-MM') = p_ym;

  return jsonb_build_object('year_month', p_ym, 'stores', v_stores, 'gate', v_gate);
end $function$;
