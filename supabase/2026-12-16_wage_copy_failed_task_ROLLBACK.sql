-- 賃金コピー失敗の本部タスクの戻し: 関数を消す（すでに作られた本部タスクはそのまま残る。不要なら本部タスクの画面から消す）
begin;
drop function if exists public.hq_add_wage_copy_task(uuid, text, text);
commit;
