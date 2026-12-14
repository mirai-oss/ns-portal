-- 24番 手順②: 黒霧屋 新横浜の「運営法人の履歴」を切る（〜2026-10-31 トーホー ／ 2026-11-01〜 LiveGate）
-- 【下書き・未適用】stores.corporation_id（現在の法人）は変えない（手順③＝最後。担当Aの経営D修正のあと）。過去の行も書き換えない。
-- 本番の履歴テーブルは、いま「トーホー 2000-01-01〜（終了日なし）」の1行だけ。
begin;
do $$
declare v_store uuid := '1cbb4844-8583-494d-bbbc-d4f68a4a13fb'; v_lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b'; v_cur public.store_corporation_periods%rowtype;
begin
  select * into v_cur from public.store_corporation_periods where store_id = v_store and valid_to is null;
  if not found or v_cur.corporation_id <> '9f3f5239-d346-42b9-86cf-144e246cebeb' then raise exception '想定と違います（いまの期間がトーホーの1本ではありません）。中止します'; end if;
  update public.store_corporation_periods set valid_to = date '2026-10-31' where id = v_cur.id;
  insert into public.store_corporation_periods (store_id, corporation_id, valid_from, note)
    values (v_store, v_lg, date '2026-11-01', '運営法人をLiveGateへ変更（社長確認 12/14・24番）。賃貸借契約法人はN-Style（別表で管理）');
end $$;
-- 確認: この2行になること
select p.valid_from, p.valid_to, c.name from public.store_corporation_periods p join public.corporations c on c.id = p.corporation_id
 where p.store_id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb' order by p.valid_from;
commit;
