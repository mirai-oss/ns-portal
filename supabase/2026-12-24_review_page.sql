-- 口コミの文章サポート: お客様に見せる正式な店名と、店ごとの料理の候補ボタン。2026-12-24。何度流しても同じ結果。
-- 戻し: 2026-12-24_review_page_rollback.sql。どちらも「集客 → 設定 → 看板」で直せる。すでに入っている値は上書きしない。
begin;
alter table public.shukyaku_brands add column if not exists customer_name text not null default '';       -- 空なら name を使う
alter table public.shukyaku_brands add column if not exists review_menu text[] not null default '{}';     -- 料理の候補（事実の選択肢だけ。ほめ言葉は入れない）
update public.shukyaku_brands b set customer_name = v.n
from (values
  ('c5e19fca-c6ad-4dae-998f-632d9de9885c'::uuid, '鳥一代 本店'),
  ('668107d0-9648-4a4d-b7b7-eb407cfc9d58'::uuid, null),
  ('fa2be822-6811-4f6d-b798-a93f0b76dd96'::uuid, null),
  ('d6804d87-9805-42da-8f72-78c250cd7350'::uuid, null),
  ('3fdca962-c609-46d4-afa1-8fa17fac38fc'::uuid, null),
  ('cc614ea5-60c6-4d70-807f-6a453d04fcc8'::uuid, '鶏武者 川崎店'),
  ('8d9842a1-bc49-4734-97da-b869aec8ff8c'::uuid, '鶏武者 新横浜店'),
  ('f9574570-549f-45d0-9776-68025a93a5e4'::uuid, null),
  ('0f62c3ab-82af-4e6c-bcf5-1f411680784f'::uuid, null),
  ('f5e171e9-1d61-4b66-b431-24a3671ccd0b'::uuid, null),
  ('2a474a81-342e-4f5e-823a-49b384b02c2a'::uuid, null),
  ('8ba1b796-1095-4dd9-8994-43a06054655e'::uuid, null)
) as v0(id, fixed)
cross join lateral (
  -- 決めた名前が無い店は、Googleに出ている名前（12/15 の店名統一で正としたもの）
  select v0.id, coalesce(v0.fixed, (select s.google_display_name from public.google_review_snapshots s
    join public.shukyaku_brands x on x.listing_id = s.listing_id where x.id = v0.id and s.google_display_name <> '' order by s.fetched_on desc limit 1)) as n
) v
where b.id = v.id and b.customer_name = '' and v.n is not null;
update public.shukyaku_brands set review_menu = array['参鶏湯','焼き鳥','鳥刺し','お酒']
where id = 'c5e19fca-c6ad-4dae-998f-632d9de9885c' and review_menu = '{}';
commit;
