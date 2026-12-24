-- 先に review-assist を前の版へ戻してから流す
alter table public.shukyaku_brands drop column if exists review_menu_i18n;
