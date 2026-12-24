-- 口コミの文章サポート: 料理のボタンの外国語（英・簡体・繁体・韓）。2026-12-24。何度流しても同じ結果。戻し: 2026-12-24b_review_lang_rollback.sql
-- 形: {"参鶏湯":{"en":"…","zh":"…","tw":"…","ko":"…"}}。無い料理は、最初に外国語で開かれたときに review-assist が訳して足す。
begin;
alter table public.shukyaku_brands add column if not exists review_menu_i18n jsonb not null default '{}';
update public.shukyaku_brands set review_menu_i18n = '{
 "参鶏湯":{"en":"Samgyetang (chicken soup)","zh":"参鸡汤","tw":"參雞湯","ko":"삼계탕"},
 "焼き鳥":{"en":"Yakitori (chicken skewers)","zh":"烤鸡串","tw":"烤雞肉串","ko":"야키토리(닭꼬치)"},
 "鳥刺し":{"en":"Torisashi (chicken sashimi)","zh":"鸡肉刺身","tw":"雞肉刺身","ko":"닭고기 사시미"},
 "お酒":{"en":"Alcoholic drinks","zh":"酒","tw":"酒","ko":"술"}}'::jsonb
where id = 'c5e19fca-c6ad-4dae-998f-632d9de9885c' and review_menu_i18n = '{}'::jsonb;
commit;
