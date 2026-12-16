-- 【使わない】担当Fの1本(2026-12-16_shinyokohama_user_corp_close)に統合。このファイルは実行しないこと。
-- 24番③（黒霧屋 新横浜の stores.corporation_id を LiveGate へ）の直後に実行する、人と法人の所属の付け替え。
-- 対象: 黒霧屋 新横浜が主たる所属で、トーホーの自動所属(auto_store・2000-01-01〜終了日なし)が「期待と合わなくなる」在職者。
-- やること: ①そのトーホー行に終了日 2026-10-31 を入れ、主たる所属をはずす ②LiveGate の行(すでに有効)を主たる所属にする。履歴は消さない。
-- ③より前に実行しない（期待が変わる前に終了日を入れると、自動追加がトーホーを入れ直すため）。何度流しても結果は同じ。
-- 戻し: 2026-12-16_kurogiriya_shinyokohama_user_corp_after_step3_ROLLBACK.sql
begin;

do $$
declare tg uuid := '9f3f5239-d346-42b9-86cf-144e246cebeb'; lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b'; n int; guard int;
begin
  select count(*) into guard from stores where name = '黒霧屋 新横浜' and corporation_id = lg;
  if guard <> 1 then raise exception '③(stores.corporation_id=LiveGate)が済んでいないので実行しません'; end if;

  create temp table _fix on commit drop as
  select uc.id as toho_id, uc.user_id
    from user_corporations uc join users u on u.id = uc.user_id
   where uc.corporation_id = tg and uc.source = 'auto_store' and uc.valid_to is null and coalesce(u.is_active, true)
     and not exists (select 1 from v_user_corporations_expected e where e.user_id = uc.user_id and e.corporation_id = uc.corporation_id)
     and exists (select 1 from user_corporations l where l.user_id = uc.user_id and l.corporation_id = lg
                   and l.valid_from <= current_date and (l.valid_to is null or l.valid_to >= current_date));
  update user_corporations set valid_to = date '2026-10-31', is_primary = false where id in (select toho_id from _fix);
  get diagnostics n = row_count;
  update user_corporations l set is_primary = true
   where l.corporation_id = lg and l.valid_to is null and l.user_id in (select user_id from _fix)
     and not exists (select 1 from user_corporations p where p.user_id = l.user_id and p.is_primary and p.valid_to is null and p.id <> l.id);
  raise notice 'トーホー行に終了日を入れた件数: %', n;
end $$;

commit;
