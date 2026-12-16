-- 24番 ③の所属の終了を戻す: 終了日を入れた「店舗由来のトーホー所属」を再び有効にし、主たる所属を戻す
-- 使い方: 終了日は 2026-10-31 を入れてあるので、そのまま実行する。③の戻し（stores の1行を戻す）と一緒に使う。
begin;
do $$
declare p_end date := date '2026-10-31';   -- 適用時に入れた終了日（トーホーの運営法人の期間の終わりに合わせた日）
        v_to uuid := '9f3f5239-d346-42b9-86cf-144e246cebeb'; v_lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b'; n int;
begin
  -- 先に LiveGate の主たる所属を外す（主たる所属は1人1つの制限）
  update public.user_corporations lg set is_primary = false
   where lg.corporation_id = v_lg and lg.source = 'auto_contract' and lg.is_primary and lg.valid_to is null
     and lg.user_id in (select user_id from public.user_corporations t where t.corporation_id = v_to and t.source = 'auto_store' and t.valid_to = p_end and t.is_primary);
  update public.user_corporations t set valid_to = null
   where t.corporation_id = v_to and t.source = 'auto_store' and t.valid_to = p_end and t.is_primary;
  get diagnostics n = row_count;
  raise notice '再び有効にした行: %', n;
end $$;
commit;
