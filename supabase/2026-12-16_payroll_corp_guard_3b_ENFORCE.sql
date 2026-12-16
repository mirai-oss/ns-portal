-- 3b を「記録のみ」から「止める」に切り替える（1週間見て、would_block の記録が想定どおりのときだけ・社長の OK のあと）
begin;
create or replace function public.payroll_corp_guard_3b_enforce() returns boolean language sql stable set search_path = public as $$ select true $$;
commit;
