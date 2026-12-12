-- 2026-12-13 担当A: 委託先の入金コメント表に「更新の合図」(ns:deposit)を付ける（中身は送らない合図だけ・管理ボード21番）。
-- 【rollback】 drop trigger を ns_rt_detach 相当で外す（下の ROLLBACK ファイル）
select public.ns_rt_attach('public.settle_deposit_comments', 'ns:deposit');
