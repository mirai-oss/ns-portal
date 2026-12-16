-- 24番 ③と同じ日に入れる: 黒霧屋 新横浜の在籍者の「店舗由来のトーホー所属」を終わらせ、主たる所属を LiveGate に付け替える
-- 【下書き・未適用】必ず ③（stores.corporation_id の切替）と同じ取引の中で、切替のあとに実行する。
--   理由: 切替後は v_user_corporations_expected から「店舗由来のトーホー所属」の根拠が消え、毎朝の差分チェックが
--         「自動で入れた所属が今の所属店舗・契約と合わなくなった人」として #人事 へ通知し続けるため。
-- 対象: source='auto_store'・トーホー・いま有効・在職で、切替後の「有るべき所属」に無い人（予行の試算=30人。ほかのトーホー行を持つ人は0人）。
-- 変えること: ①その行に終了日（2026-10-31＝トーホーの運営法人の期間の終わりに合わせる。担当A推奨・切替日に左右されない）を入れる（削除しない＝履歴は残る）②その人の LiveGate の有効な所属（すでに全員が持っている）を主たる所属にする。
-- 変えないこと: LiveGate など他の所属・手入力(manual)の所属・退職者の行・社内情報管理側の別の所属表（info.user_corporations）。
begin;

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
declare n int; v_end date := date '2026-10-31'; v_lg uuid := 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b';
begin
  select count(*) into n from _uc_close;
  if n <> 30 then raise exception '対象が想定（30人）と違います（%人）。中止します。人数を確かめ直してください', n; end if;
  -- 先に終了日を入れる（主たる所属は1人1つまでの制限があるため、終了→付け替えの順）
  update public.user_corporations uc set valid_to = greatest(v_end, uc.valid_from) where uc.id in (select id from _uc_close);
  -- LiveGate の有効な所属を主たる所属に（その人に、ほかに有効な主たる所属が無いときだけ）
  update public.user_corporations lg set is_primary = true
   where lg.corporation_id = v_lg and lg.valid_from <= current_date and (lg.valid_to is null or lg.valid_to >= current_date)
     and lg.user_id in (select user_id from _uc_close)
     and not exists (select 1 from public.user_corporations p where p.user_id = lg.user_id and p.is_primary and p.valid_to is null and p.id <> lg.id);
end $$;

-- 確認: 差分チェックの「合わなくなった人」が 0 になる／全員に有効な所属と主たる所属がある
select (select count(*) from _uc_close) as closed,
       (select count(*) from _uc_close c where not exists (select 1 from public.user_corporations p where p.user_id = c.user_id and p.is_primary and p.valid_to is null)) as no_primary_left,
       (select count(distinct uc.user_id) from public.user_corporations uc join public.users u on u.id = uc.user_id
         where uc.source like 'auto_%' and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date) and coalesce(u.is_active, true)
           and not exists (select 1 from public.v_user_corporations_expected e where e.user_id = uc.user_id and e.corporation_id = uc.corporation_id)) as extra_after;
commit;
