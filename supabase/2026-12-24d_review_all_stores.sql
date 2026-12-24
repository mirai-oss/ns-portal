-- 口コミの文章サポートを全店（12の看板）へ。料理のボタンと、お店用の口コミURLも用意する。2026-12-24（社長OK）。何度流しても同じ結果。
-- 料理は、ぐるなび等の公開情報で確かめられたものだけ。「集客 → 設定 → 看板」で直せる。すでに入っている値は上書きしない。
-- 戻し: update public.shukyaku_brands set review_assist = false where id <> 'c5e19fca-c6ad-4dae-998f-632d9de9885c';（QRは Google へ直行に戻る）
begin;
update public.shukyaku_brands b set review_menu = v.m from (values
  ('鳥一代 はなれ', array['参鶏湯','焼き鳥','鳥刺し','お酒']),
  ('鳥一代 恵比寿', array['参鶏湯','焼き鳥','お酒']),
  ('鳥一代 新橋店', array['参鶏湯','焼き鳥','お酒']),
  ('芝の鳥一代', array['参鶏湯','焼き鳥','お酒']),
  ('鶏武者 川崎店', array['焼き鳥','もつ鍋','お酒']),
  ('鶏武者 新横浜店', array['焼き鳥','もつ鍋','お酒']),
  ('和食と個室居酒屋 匠味 川崎店', array['刺身','もつ鍋','お酒']),
  ('和食と個室居酒屋 匠味 新横浜店', array['刺身','もつ鍋','お酒']),
  ('海鮮と日本酒 うお蔵 新横浜店', array['刺身','わっぱ飯','日本酒']),
  ('黒霧屋 新横浜店', array['もつ鍋','鶏シュウマイ','お酒']),
  ('カラオケ 彩-irodori 新横浜アリーナ通り店', array['お酒','ソフトドリンク','フード'])
) as v(n, m) where b.customer_name = v.n and b.review_menu = '{}';
-- 訳は、本店で確かめたものを使い回す。無い料理は、最初に外国語で開かれたときに足される
update public.shukyaku_brands b set review_menu_i18n = (
  select coalesce(jsonb_object_agg(k.key, k.value), '{}'::jsonb) from jsonb_each((select review_menu_i18n from public.shukyaku_brands where id = 'c5e19fca-c6ad-4dae-998f-632d9de9885c')) k where k.key = any(b.review_menu))
where b.review_menu_i18n = '{}'::jsonb and b.id <> 'c5e19fca-c6ad-4dae-998f-632d9de9885c';
insert into public.review_links (code, brand_id, label)
select substr(md5(gen_random_uuid()::text || b.id::text), 1, 10), b.id, 'お店用' from public.shukyaku_brands b
where b.is_active and b.place_id is not null and not exists (select 1 from public.review_links l where l.brand_id = b.id and l.label = 'お店用');
update public.shukyaku_brands set review_assist = true, updated_at = now() where is_active and place_id is not null and customer_name <> '' and not review_assist;
commit;
