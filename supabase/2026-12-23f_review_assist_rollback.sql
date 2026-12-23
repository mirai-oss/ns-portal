-- 戻し: 先に review-go を前の版に戻してから流す（すぐ止めるだけなら update shukyaku_brands set review_assist=false で足りる）
begin;
drop function if exists public.review_assist_take(uuid, text);
drop table if exists public.review_assist_usage;
alter table public.shukyaku_brands drop column if exists review_assist;
delete from public.tenant_scope_registry where table_name = 'review_assist_usage';
commit;
