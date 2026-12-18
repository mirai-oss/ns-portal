-- 【下書き・本番未適用】既存の「本部」にトーホーを付けて、トーホー本社として使う（店は新しく作らない）。
--   社長決定(12/18): 「本部をトーホー本社にする」。変わること: 本部の役員1人分の人件費は全額トーホー本社／本部所属の役員の賃金変更の止まる条件は「トーホーの確定月だけ」。
--   前提の順番: LiveGate 宛ての請求書1件を LiveGate 本社へ移したあとに流す（移す前に流すと、LiveGate の費用がトーホー本社に入ったままになるので、下の前提の確認で止める）。
--   店舗マスタは担当F の持ち場。担当F 不在のため担当B が作成（WORKLOG に記録する）。
begin;

-- 前提の確認（ずれていたら何もせず止める）
do $g$
declare v_n int; v_toho uuid;
begin
  select id into v_toho from public.corporations where name = 'トーホー';
  if v_toho is null then raise exception '前提が違います: 法人 トーホー が見つかりません'; end if;
  if not exists (select 1 from public.stores where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq' and not is_active and corporation_id is null) then
    raise exception '前提が違います: 「本部」が想定の形（hq・非稼働・法人なし）ではありません'; end if;
  if exists (select 1 from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') then raise exception '前提が違います: 本部にすでに法人の期間があります'; end if;
  -- 本部に残っている請求書の損益のうち、宛名の法人がトーホー以外のもの（LiveGate 宛ての1件など）が残っていたら止める（先に移す）
  select count(*) into v_n from public.pl_entries e join public.invoices i on i.id::text = split_part(e.source_key, ':', 2)
    where e.store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and e.deleted_at is null and e.source_key like 'inv:%' and i.corporation_id is distinct from v_toho;
  if v_n > 0 then raise exception '前提が違います: トーホー以外の法人宛ての請求書の損益が本部に % 件残っています（先に各法人の本社へ移してください）', v_n; end if;
end $g$;

-- 本部にトーホーを付ける（1行）
update public.stores set corporation_id = (select id from public.corporations where name = 'トーホー')
 where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq' and corporation_id is null;

-- 法人の期間（2000-01-01 から現在まで）
insert into public.store_corporation_periods (store_id, corporation_id, valid_from, valid_to, note)
select s.id, s.corporation_id, date '2000-01-01', null, '本部をトーホー本社として使う（2026-12-18・社長決定）'
  from public.stores s where s.id = '7750652c-6766-4246-9855-a20fe97c0c37';

-- 入れたあとの確認（ずれていたら全部取り消して止める）
do $g$
begin
  if not exists (select 1 from public.stores s join public.corporations c on c.id = s.corporation_id
                  where s.id = '7750652c-6766-4246-9855-a20fe97c0c37' and c.name = 'トーホー' and s.name = '本部' and s.location_type = 'hq' and not s.is_active) then
    raise exception '結果が違います: 本部の形が想定と違います'; end if;
  if (select count(*) from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') <> 1 then raise exception '結果が違います: 法人の期間が1つになっていません'; end if;
  if (select count(*) from public.stores where is_active) <> 14 then raise exception '結果が違います: 営業中の店の数が変わっています'; end if;
end $g$;

commit;
