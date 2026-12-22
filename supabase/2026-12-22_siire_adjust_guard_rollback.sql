-- 戻し: 守りを外す（apply を 2026-11-10 版へ）＋ 判定関数を消す
CREATE OR REPLACE FUNCTION public.siire_adjust_apply(p_ym text, p_mode text DEFAULT 'apply'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare pv jsonb; rows jsonb := '[]'::jsonb; st jsonb; res jsonb; scope jsonb;
begin
  if p_mode not in ('apply','remove') then raise exception 'p_mode は apply か remove'; end if;
  pv := siire_adjust_preview(p_ym);
  scope := jsonb_build_array(jsonb_build_object('source','自動｜仕入高差額調整','year_month',p_ym));
  if p_mode = 'apply' then
    if (pv->'gate'->>'invoice_total_count')::int = 0 then raise exception 'この月のインフォマート請求書がありません'; end if;
    if jsonb_array_length(pv->'gate'->'pending') > 0 then
      raise exception '未承認（MF未登録）の請求書が % 件あります。すべて承認してから実行してください', jsonb_array_length(pv->'gate'->'pending');
    end if;
    for st in select * from jsonb_array_elements(pv->'stores') loop
      if (st->>'adjust')::numeric <> 0 then
        rows := rows || jsonb_build_object('year_month', p_ym, 'store_id', st->>'store_id', 'item', '仕入高', 'category', 'F',
          'amount', (st->>'adjust')::numeric, 'memo', '自動｜仕入高差額調整', 'sub_item', 'インフォマート請求書へ置き換え',
          'source', '自動｜仕入高差額調整', 'source_key', 'siire-adjust:' || p_ym || ':' || (st->>'store_id'));
      end if;
    end loop;
  end if;
  res := pl_entries_bulk_upsert(rows, 'replace_source', false, null, scope);
  if coalesce((res->>'ok')::boolean, false) is not true then raise exception 'PLへの書き込みに失敗しました: %', res; end if;
  if p_mode = 'apply' then
    update public.invoices set pl_fee_reflected_at = now(), updated_at = now()
     where intake_source = 'infomart' and mf_journal_id is not null and invoice_status <> 'cancelled'
       and target_year_month = (p_ym || '-01')::date and pl_fee_reflected_at is null;
  else
    update public.invoices i set pl_fee_reflected_at = null, pl_fee_reflected_by = null, updated_at = now()
     where i.intake_source = 'infomart' and i.target_year_month = (p_ym || '-01')::date and i.pl_fee_reflected_at is not null
       and not exists (select 1 from public.invoice_pl_reflections r where r.invoice_id = i.id);
  end if;
  return jsonb_build_object('mode', p_mode, 'rows', jsonb_array_length(rows), 'result', res);
end $function$;
drop function if exists public.siire_adjust_guard(numeric, numeric);
