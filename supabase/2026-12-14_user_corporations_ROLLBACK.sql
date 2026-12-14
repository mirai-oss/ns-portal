-- 戻し: 人と法人の所属・共通関数・hq_corps のビュー化を、すべて元に戻す。既存データは変更していないので影響なし。
begin;
drop view if exists public.hq_corps;
do $$ begin
  if to_regclass('public.hq_corps_old_20261214') is not null and to_regclass('public.hq_corps') is null then
    alter table public.hq_corps_old_20261214 rename to hq_corps;
  end if;
end $$;
drop view if exists public.v_user_corporations_expected;
drop function if exists public.is_corp_admin(uuid);
drop function if exists public.can_see_store(uuid);
drop function if exists public.store_corp_today(uuid);
drop function if exists public.can_see_corp(uuid);
drop function if exists public.my_corp_ids();
drop table if exists public.user_corporations;
commit;
