-- 台帳の「媒体だけの文」が古い9か所を、媒体の今の内容・1/1 の予定に合わせる（2026-12-28）。媒体は変えない
--   鶏武者 新横浜のぐるなび: 週末料金は税込 +550 円（12/27 に媒体を直したときの分）。12月の注意書きは、1月からの内容では外す
-- 値が書いてあるとおりのときだけ直す。流し直しても変わらない
begin;
do $$
declare n int;
begin
  create temp table x(id uuid, k text, old text, new text) on commit drop;
  insert into x values
    ('f36bec92-abf2-43d3-b050-9d33a67325fa','NOTICE04','金土祝前日週末料金+500円','金土祝前日週末料金+550円（税込）'),
    ('ba7cb714-46a9-43db-8999-0a713604ee05','NOTICE04','金土祝前日週末料金+500円','金土祝前日週末料金+550円（税込）'),
    ('a90ca4d0-5f2f-4ee1-b5a5-9db3c95dfdd3','NOTICE03','金土祝前日は2時間制と週末料金+500円','金土祝前日は2時間制と週末料金+550円（税込）'),
    ('f53acf64-1c09-4505-9c50-631d386f7d8e','NOTICE03','金土祝前日は2時間制と週末料金+500円','金土祝前日は2時間制と週末料金+550円（税込）'),
    ('b7cdc392-e4aa-4e6b-b2eb-34fdb20e5bc7','NOTICE05','12月の利用不可',''),
    ('ba7cb714-46a9-43db-8999-0a713604ee05','NOTICE05','12月は利用不可',''),
    ('f53acf64-1c09-4505-9c50-631d386f7d8e','NOTICE04','12月は利用不可',''),
    ('2de08a05-3f40-44d5-afb8-ac7590e3beee','NOTICE03',null,'当日ご予約の場合内容が変更になる可能性があります'),
    ('a4597b1f-8acc-4ddc-a67e-5f8033fe937e','NOTICE03',null,'このコースにはノーマル飲み放題がついています◎+1100円で全種類プレミアム飲み放題が追加できます♪');
  update crs_media_listings l set overrides = l.overrides || y.v
    from (select x.id, jsonb_object_agg(x.k, x.new) v from x join crs_media_listings m on m.id = x.id
           where m.media = 'gnavi' and (m.overrides->>x.k) is not distinct from x.old group by x.id) y
   where l.id = y.id;
  select count(*) into n from x join crs_media_listings m on m.id = x.id where m.overrides->>x.k = x.new;
  raise notice '合っている所 % / 9', n;
end $$;
commit;
