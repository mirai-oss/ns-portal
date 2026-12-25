-- 第2段の戻し。始めていない席（これから）は消える。flr_start は 2026-12-25d_floor.sql を流し直して戻す
begin;
drop function if exists public.flr_put(uuid,uuid,date,text,text,int,text,uuid,timestamptz,timestamptz,uuid,uuid);
delete from public.flr_visits where started_at is null;
alter table public.flr_visits drop column if exists planned_at;
alter table public.flr_visits alter column started_at set not null;
commit;
