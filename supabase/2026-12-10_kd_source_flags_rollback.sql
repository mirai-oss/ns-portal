-- 2026-12-10_kd_source_flags.sql の取り消し（スイッチの表を消す。表が無いときは集計の関数は自動で旧入金DBを使う）
drop table if exists public.kd_source_flags;
