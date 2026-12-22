-- 2026-12-21 担当C(下書き・未適用): 仕入高の置き換え(siire_adjust_apply)に「調整が大きすぎるときは止める」守りを足す。
-- 守り: 店ごとの調整額が、日次取込の仕入(cost_auto)の20%を超える、または日次取込が無い(0/未取込)のに調整が出る → apply を止めて理由を出す。remove は止めない。
-- 変更するのは apply と、判定だけの小さい関数 siire_adjust_guard の新規追加。siire_adjust_preview は変えない（12/3版のまま）。
-- rollback: 2026-11-10_siire_adjust_mark_reflected.sql の siire_adjust_apply を再実行 ＋ drop function siire_adjust_guard(numeric, numeric);
create or replace function public.siire_adjust_guard(p_adjust numeric, p_siire numeric)
returns text language sql immutable set search_path to 'public' as $$
  select case
    when coalesce(p_adjust,0) = 0 then null
    when coalesce(p_siire,0) <= 0 then '日次取込の仕入が未取込（0）のため、調整額' || p_adjust::bigint || '円は大きすぎます'
    when abs(p_adjust) > p_siire * 0.2 then '調整額' || p_adjust::bigint || '円が日次取込の仕入の20%を超えています'
    else null end
$$;
revoke all on function public.siire_adjust_guard(numeric, numeric) from public, anon, authenticated;
grant execute on function public.siire_adjust_guard(numeric, numeric) to authenticated;

CREATE OR REPLACE FUNCTION public.siire_adjust_apply(p_ym text, p_mode text DEFAULT 'apply'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare pv jsonb; rows jsonb := '[]'::jsonb; st jsonb; res jsonb; scope jsonb; g text;
begin
  if p_mode not in ('apply','remove') then raise exception 'p_mode は apply か remove'; end if;
  pv := siire_adjust_preview(p_ym);
  scope := jsonb_build_array(jsonb_build_object('source','自動｜仕入高差額調整','year_month',p_ym));
  if p_mode = 'apply' then
    if (pv->'gate'->>'invoice_total_count')::int = 0 then raise exception 'この月のインフォマート請求書がありません'; end if;
    if jsonb_array_length(pv->'gate'->'pending') > 0 then
      raise exception '未承認（MF未登録）の請求書が % 件あります。すべて承認してから実行してください', jsonb_array_length(pv->'gate'->'pending');
    end if;
    -- 2026-12-21: 大きすぎる調整は止める（精算書ルートの扱いが変わった等で、PLの原価が大きく消えるのを防ぐ）
    for st in select * from jsonb_array_elements(pv->'stores') loop
      g := siire_adjust_guard((st->>'adjust')::numeric, (st->>'siire')::numeric);
      if g is not null then raise exception '仕入高の置き換えを止めました（%）: %。請求書の科目・ルート・日次取込を確かめてください', st->>'store_name', g; end if;
    end loop;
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
  -- 請求書側の「PL反映済み」フラグ（一覧の『PL未反映』から外す／戻す）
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
