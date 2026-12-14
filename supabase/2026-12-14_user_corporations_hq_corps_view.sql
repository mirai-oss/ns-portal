-- 法人一覧の一本化: hq_corps（corporations と同じ4行・FK参照なし）を、corporations を映すビューに置き換える。
-- 旧表は hq_corps_old_20261214 に名前を変えて残す（1か月後に削除）。戻し: ROLLBACK ファイル。
begin;
alter table public.hq_corps rename to hq_corps_old_20261214;
create view public.hq_corps with (security_invoker = true) as
  select id, coalesce(display_name, name) as name, is_active, sort_order, created_at from public.corporations;
revoke all on public.hq_corps from anon, authenticated;
grant select on public.hq_corps to authenticated, service_role, ai_reader;
commit;
