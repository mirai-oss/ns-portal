-- 日報カードの「デリバリー売上の一部（Uber Eats）が未連携」の注意を消す（2026-12-21・社長指示）。
-- 【内容】取込があるデリバリー媒体の一覧（delivery_channel_linked）に ubereats を足す。使うのは daily_report_card_vm の unlinked_channels／unlinked_note だけ。
-- 【影響】数字・評価は変わらない（注意の文が出なくなるだけ）。取込が無い別の媒体が増えた場合は、今までどおり注意が出る。
-- 【rollback】 create or replace function public.delivery_channel_linked(p_channel text) returns boolean language sql immutable as $$ select p_channel = 'rocketnow' $$;

create or replace function public.delivery_channel_linked(p_channel text) returns boolean
language sql immutable as $$ select p_channel in ('rocketnow', 'ubereats') $$;
