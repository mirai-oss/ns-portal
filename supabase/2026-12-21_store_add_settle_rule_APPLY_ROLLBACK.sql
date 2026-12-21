-- 戻し（APPLY を取り消す）。②③ は消す。
-- ① seisan_rule_ensure の文言は、非公開リポジトリ NStyle-AI の docs/守り1_文言直しの戻し用_2026-12-21.sql（元の文・人名を含むためここには置かない）を流して戻す。権限は変わらない。
begin;
drop function if exists public.smv2_settle_rule_state(uuid);
drop function if exists public.smv2_settle_rule_confirm(uuid, text);
commit;
