-- 24番 ③（まとめて1本）: 黒霧屋 新横浜の「今の法人」を トーホー → LiveGate に切り替え、在籍者のトーホー所属を終わらせる
-- 【下書き・未適用】司令塔の確認 → 担当Fの画面で社長ご本人のOK → 本番で begin;…rollback; の予行 → 適用 → 確認 の順。
-- 1つの取引に入れる。途中で条件に合わなければ、例外で全部取り消される（人数が30でない／付け替え後に問題の人が1人でもいる）。
-- 変えるのは: ①stores の1行の1項目 ②「店舗由来(auto_store)のトーホー所属」30件の終了日(2026-10-31＝トーホーの運営法人の期間の終わり)と主たる所属の外し
--             ③その30人の LiveGate の有効な所属(auto_contract)を主たる所属にする。削除はしない（履歴は残る）。
-- 変えないもの: 運営法人の期間表・賃貸借の表・過去の行の法人・手入力(manual)の所属・退職者の行・社内情報管理側の別の所属表(info.user_corporations)。
begin;

-- ① stores（今の法人）。いま トーホー のときだけ
do $$
declare n int;
begin
  update public.stores set corporation_id = 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b'          -- LiveGate
   where id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb'                                        -- 黒霧屋 新横浜
     and corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb';                           -- いまトーホー
  get diagnostics n = row_count;
  if n <> 1 then raise exception '想定と違います（黒霧屋 新横浜の今の法人がトーホーではありません）。全部中止します'; end if;
end $$;

-- ② 対象者（切替後の「有るべき所属」に無くなった、店舗由来のトーホー所属・在職）
create temporary table _uc_close on commit drop as
select uc.id, uc.user_id
  from public.user_corporations uc
  join public.users u on u.id = uc.user_id
 where uc.source = 'auto_store'
   and uc.corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb'                       -- トーホー
   and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)
   and coalesce(u.is_active, true)
   and not exists (select 1 from public.v_user_corporations_expected e
                    where e.user_id = uc.user_id and e.corporation_id = uc.corporation_id);

do $$
declare n int; bad int; v_end date := date '2026-10-31'; v_lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b';
begin
  select count(*) into n from _uc_close;
  if n <> 30 then raise exception '対象が想定（30人）と違います（%人）。全部中止します', n; end if;
  -- 先に終了日を入れ、主たる所属を外す（主たる所属は1人1つまでの制限があるため）。開始日より前にはしない
  update public.user_corporations uc set valid_to = greatest(v_end, uc.valid_from), is_primary = false
   where uc.id in (select id from _uc_close);
  -- LiveGate の有効な所属を主たる所属に（その人に、ほかに有効な主たる所属が無いときだけ）
  update public.user_corporations lg set is_primary = true
   where lg.corporation_id = v_lg and lg.valid_from <= current_date and (lg.valid_to is null or lg.valid_to >= current_date)
     and lg.user_id in (select user_id from _uc_close)
     and not exists (select 1 from public.user_corporations p where p.user_id = lg.user_id and p.is_primary and p.valid_to is null and p.id <> lg.id);

  -- ③ 確認（1人でも問題があれば、全部取り消す）
  select count(*) into bad from _uc_close c
   where not exists (select 1 from public.user_corporations p where p.user_id = c.user_id and p.is_primary and p.valid_to is null);
  if bad > 0 then raise exception '付け替え後に主たる所属が無い人が%人います。全部中止します', bad; end if;
  select count(distinct uc.user_id) into bad
    from public.user_corporations uc join public.users u on u.id = uc.user_id
   where uc.source like 'auto_%' and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date) and coalesce(u.is_active, true)
     and not exists (select 1 from public.v_user_corporations_expected e where e.user_id = uc.user_id and e.corporation_id = uc.corporation_id);
  if bad > 0 then raise exception '付け替え後も「所属が合わなくなった人」が%人います。全部中止します', bad; end if;
end $$;

-- 結果の表示
select s.name, c.name as now_corp, (select count(*) from _uc_close) as closed_users
  from public.stores s join public.corporations c on c.id = s.corporation_id
 where s.id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb';
commit;
