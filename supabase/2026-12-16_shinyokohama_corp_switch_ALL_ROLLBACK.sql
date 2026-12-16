-- 24番 ③の戻し（まとめて1本・同じ取引）: 先に LiveGate の主たる所属を外す → トーホー所属を戻す → stores を戻す
-- 条件: 終了日 2026-10-31 のトーホー(auto_store)の行が、③で終わらせた30件だけであること（適用前に0件だったことは確認済み）。違えば全部中止。
begin;
do $$
declare n int; v_to uuid := '9f3f5239-d346-42b9-86cf-144e246cebeb'; v_lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b';
begin
  select count(*) into n from public.user_corporations where corporation_id = v_to and source = 'auto_store' and valid_to = date '2026-10-31';
  if n <> 30 then raise exception '戻す対象が想定（30件）と違います（%件）。全部中止します', n; end if;
  -- ① LiveGate の主たる所属を外す（主たる所属は1人1つの制限のため先に）
  update public.user_corporations lg set is_primary = false
   where lg.corporation_id = v_lg and lg.source = 'auto_contract' and lg.is_primary and lg.valid_to is null
     and lg.user_id in (select user_id from public.user_corporations t where t.corporation_id = v_to and t.source = 'auto_store' and t.valid_to = date '2026-10-31');
  -- ② トーホー所属を戻す（終了日を空に・主たる所属に。③の対象は全員トーホーが主たる所属だった）
  update public.user_corporations t set valid_to = null, is_primary = true
   where t.corporation_id = v_to and t.source = 'auto_store' and t.valid_to = date '2026-10-31';
  -- ③ stores を戻す
  update public.stores set corporation_id = v_to
   where id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb' and corporation_id = v_lg;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'stores の戻しが想定と違います。全部中止します'; end if;
end $$;
commit;
