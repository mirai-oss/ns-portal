-- 24番 ③: 黒霧屋 新横浜の stores.corporation_id（今の法人）を トーホー → LiveGate に切り替える
-- 【下書き・未適用】司令塔に見せて OK → 担当Fの画面で社長本人の OK → 本番で begin;…rollback; の予行 → 適用 → 確認 の順。
-- 前提（12/15までに本番済み）: 運営法人の期間（〜2026-10-31 トーホー／2026-11-01〜 LiveGate）・賃貸借契約法人（N-Style）・resolve_store/corp-scope の日付対応。
-- 変えるのは stores の 1 行の 1 項目だけ。過去の行・期間表・賃貸借表は変えない。
begin;

do $$
declare n int;
begin
  update public.stores
     set corporation_id = 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b'          -- LiveGate
   where id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb'                      -- 黒霧屋 新横浜
     and corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb';         -- いま トーホー のときだけ
  get diagnostics n = row_count;
  if n <> 1 then raise exception '想定と違います（黒霧屋 新横浜の今の法人がトーホーではありません）。中止します'; end if;
end $$;

-- 確認: 今の法人=LiveGate／運営法人の期間は変わらず／賃貸借=N-Style
select s.name, c.name as now_corp, public.store_corp_today(s.id) = s.corporation_id as period_matches_now
  from public.stores s join public.corporations c on c.id = s.corporation_id
 where s.id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb';
commit;
