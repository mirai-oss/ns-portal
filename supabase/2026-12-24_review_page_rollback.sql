-- 先に review-assist と gbp-api を前の版へ戻してから流す
begin;
alter table public.shukyaku_brands drop column if exists customer_name;
alter table public.shukyaku_brands drop column if exists review_menu;
commit;
