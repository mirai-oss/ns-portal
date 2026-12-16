-- kd_replace_entries の同時実行で行が重複した件の再発防止（2026-12-16・社長OK）。定義は本番のものにロック1行を足しただけ。
CREATE OR REPLACE FUNCTION public.kd_replace_entries(p_table text, p_rows jsonb, p_run uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare n integer;
begin
  -- 2026-12-16: 同じ表の入れ替えが同時に走ると行が重複するため、順番に待つ（コミットで自動的に解放）
  perform pg_advisory_xact_lock(hashtext('kd_replace_entries:' || p_table));
  if p_table = 'kd_pl_entries' then
    delete from public.kd_pl_entries where true;
    insert into public.kd_pl_entries (year_month, store_id, store_name, item, category, amount, memo, sub_item, sync_run_id)
      select year_month, store_id, coalesce(store_name,''), coalesce(item,''), coalesce(category,''), coalesce(amount,0), coalesce(memo,''), coalesce(sub_item,''), p_run
      from jsonb_to_recordset(p_rows) as x(year_month text, store_id uuid, store_name text, item text, category text, amount numeric, memo text, sub_item text);
  elsif p_table = 'kd_spot_entries' then
    delete from public.kd_spot_entries where true;
    insert into public.kd_spot_entries (spot_id, work_date, store_id, store_name, kind, amount, headcount, memo, entered_by, entered_at, sync_run_id)
      select coalesce(spot_id,''), work_date, store_id, coalesce(store_name,''), coalesce(kind,''), coalesce(amount,0), headcount, coalesce(memo,''), coalesce(entered_by,''), coalesce(entered_at,''), p_run
      from jsonb_to_recordset(p_rows) as x(spot_id text, work_date date, store_id uuid, store_name text, kind text, amount numeric, headcount numeric, memo text, entered_by text, entered_at text);
  elsif p_table = 'kd_loan_entries' then
    delete from public.kd_loan_entries where true;
    insert into public.kd_loan_entries (year_month, store_id, store_name, corp_name, principal, memo, sync_run_id)
      select year_month, store_id, coalesce(store_name,''), coalesce(corp_name,''), coalesce(principal,0), coalesce(memo,''), p_run
      from jsonb_to_recordset(p_rows) as x(year_month text, store_id uuid, store_name text, corp_name text, principal numeric, memo text);
  else
    raise exception 'kd_replace_entries: 未対応のテーブル %', p_table;
  end if;
  get diagnostics n = row_count;
  return n;
end $function$;
