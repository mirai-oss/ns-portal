-- 【下書き・本番未適用】法人ごとの「本社」の店を3つ足す（トーホー 本社／LiveGate 本社／SK 本社）。
--   社長決定(12/18): 本社の費用を会社ごとに分けるため、会社ごとに本社を作る。N-Style 本社と同じ形（location_type='hq'・非稼働）。
--   店舗マスタは担当F の持ち場。担当F 不在のため担当B が作成（WORKLOG に記録する）。
--   店名は案（社長に確認して決める）。決まったら下の values の名前だけ直す（試験・戻しの名前も同じに）。
begin;

-- 前提の確認（ずれていたら何もせず止める）
do $g$
declare v_n int;
begin
  select count(*) into v_n from public.corporations where name in ('トーホー', 'LiveGate', 'SK');
  if v_n <> 3 then raise exception '前提が違います: 法人（トーホー・LiveGate・SK）が3つそろっていません（%）', v_n; end if;
  if exists (select 1 from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社')) then raise exception '前提が違います: 同じ名前の店がすでにあります'; end if;
  if exists (select 1 from public.stores where store_no in ('102', '103', '104')) then raise exception '前提が違います: 店番号 102〜104 がすでに使われています'; end if;
  if exists (select 1 from public.stores s join public.corporations c on c.id = s.corporation_id
              where s.location_type = 'hq' and c.name in ('トーホー', 'LiveGate', 'SK')) then raise exception '前提が違います: トーホー・LiveGate・SK にすでに本社の店があります'; end if;
  select count(*) into v_n from public.stores;
  if v_n <> 16 then raise exception '前提が違います: 店舗マスタの行数が16ではありません（%）', v_n; end if;
end $g$;

-- 店を3つ足す（営業中にはしない・精算/Lark の旗は全部 false・住所などは空）
insert into public.stores (name, display_name, location_type, is_active, corporation_id, sort_order, store_no, seisan_target, seisan_pl_categories_target, lark_enabled)
select v.nm, v.nm, 'hq', false, c.id, v.so, v.sn, false, false, false
  from (values ('トーホー 本社', 'トーホー', 16, '102'), ('LiveGate 本社', 'LiveGate', 17, '103'), ('SK 本社', 'SK', 18, '104')) v(nm, cn, so, sn)
  join public.corporations c on c.name = v.cn;

-- 法人の期間（N-Style 本社と同じ形: 2000-01-01 から現在まで）
insert into public.store_corporation_periods (store_id, corporation_id, valid_from, valid_to, note)
select s.id, s.corporation_id, date '2000-01-01', null, '本社の店を法人ごとに追加（2026-12-18・N-Style 本社と同じ形）'
  from public.stores s where s.name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');

-- 入れたあとの確認（ずれていたら全部取り消して止める）。チャットの部屋は店を足すときの仕組み(trg_new_store)が自動で1つずつ作る
do $g$
declare v_n int;
begin
  select count(*) into v_n from public.stores;
  if v_n <> 19 then raise exception '結果が違います: 店舗マスタの行数が19ではありません（%）', v_n; end if;
  select count(*) into v_n from public.stores s join public.corporations c on c.id = s.corporation_id
    where s.name = c.name || ' 本社' and s.location_type = 'hq' and not s.is_active and not s.seisan_target and not s.seisan_pl_categories_target and not s.lark_enabled;
  if v_n <> 3 then raise exception '結果が違います: 新しい本社の店3つの形が想定と違います（%）', v_n; end if;
  select count(*) into v_n from public.chat_rooms r join public.stores s on s.id = r.store_id where s.name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');
  if v_n <> 3 then raise exception '結果が違います: チャットの部屋が3つになっていません（%）', v_n; end if;
  select count(*) into v_n from public.store_corporation_periods p join public.stores s on s.id = p.store_id where s.name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');
  if v_n <> 3 then raise exception '結果が違います: 法人の期間が3つになっていません（%）', v_n; end if;
  if (select count(*) from public.stores where is_active) <> 14 then raise exception '結果が違います: 営業中の店の数が変わっています'; end if;
end $g$;

commit;
