-- 現場の画面 第2段（2026-12-25）: 「これから」の席を持てるようにする（急に入ったコースを手で足す・始める前に席を変える）
-- 25d の後に流す。何度流しても同じ結果。戻し: 2026-12-25e_floor_planned_rollback.sql
begin;
alter table public.flr_visits alter column started_at drop not null;
alter table public.flr_visits add column if not exists planned_at timestamptz;   -- 手で足した席の来店の時刻（予約から作った席は null）

drop function if exists public.flr_start(uuid,uuid,date,text,text,int,text,uuid,timestamptz,uuid,uuid);
-- 席を置く。p_at があれば提供中、無ければ「これから」。同じ番号・同じ予約で何度呼んでも1つだけ。「これから」の席に p_at つきで呼ぶと始まる
create or replace function public.flr_put(p_id uuid, p_store uuid, p_date date, p_ref text, p_table text, p_party int, p_label text,
  p_course uuid, p_at timestamptz, p_planned timestamptz, p_user uuid, p_device uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_id uuid; c public.crs_courses;
begin
  select * into c from crs_courses where id = p_course and store_id = p_store;
  if not found then raise exception 'flr: course'; end if;
  insert into flr_visits (id, store_id, visit_date, rsv_ref, table_no, party, label, course_id, course_name, stay_minutes, started_at, planned_at, created_by_user, created_by_device)
  values (p_id, p_store, p_date, p_ref, p_table, p_party, p_label, p_course, c.name, c.stay_minutes, p_at, p_planned, p_user, p_device)
  on conflict do nothing returning id into v_id;
  if v_id is not null then perform flr_copy_dishes(v_id, p_course); return v_id; end if;
  select id into v_id from flr_visits where store_id = p_store and (id = p_id or (p_ref is not null and visit_date = p_date and rsv_ref = p_ref))
   order by (id = p_id) desc limit 1;
  if v_id is null then raise exception 'flr: id'; end if; -- ほかの店の番号
  if p_at is not null then update flr_visits set started_at = p_at, updated_at = now() where id = v_id and started_at is null; end if;
  return v_id;
end $$;
revoke all on function public.flr_put(uuid,uuid,date,text,text,int,text,uuid,timestamptz,timestamptz,uuid,uuid) from public, anon, authenticated;
grant execute on function public.flr_put(uuid,uuid,date,text,text,int,text,uuid,timestamptz,timestamptz,uuid,uuid) to service_role;
commit;
