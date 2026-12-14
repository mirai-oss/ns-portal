-- テスト（本番上で取引内・最後に全部取り消し）
begin;
-- 法人切り替え・本部の未処理ダッシュボード 段階1（追加のみ・既存の動きは変えない）
-- 設計書: docs/設計書_法人切り替えと本部の横断画面_2026-12-15.md
-- 追加するもの: ①選択中の法人の保存表 user_active_corp ②is_group_viewer() ③active_corp_get/set ④my_switchable_corps ⑤hq_pending_by_corp（読み取りのみ）

create or replace function public.is_group_viewer() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from users u where u.id = auth.uid() and coalesce(u.is_active,true)
                   and (u.is_master or u.role in ('CEO','HQ')))
$$;
revoke all on function public.is_group_viewer() from public, anon;
grant execute on function public.is_group_viewer() to authenticated, service_role;

create table if not exists public.user_active_corp (
  user_id uuid primary key references public.users(id) on delete cascade,
  corporation_id uuid references public.corporations(id),   -- null = 全グループ（本部・社長のみ）
  updated_at timestamptz not null default now()
);
alter table public.user_active_corp enable row level security;
drop policy if exists user_active_corp_own_select on public.user_active_corp;
create policy user_active_corp_own_select on public.user_active_corp for select to authenticated using (user_id = auth.uid());
-- 書き込みは関数 active_corp_set（security definer）だけ。直接の書き込みの鍵は作らない。

create or replace function public.my_switchable_corps()
returns table(corporation_id uuid, corp_code text, name text, sort_order int, is_group_company boolean)
language sql stable security definer set search_path = public as $$
  select c.id, c.corp_code, coalesce(c.display_name, c.name), c.sort_order, c.is_group_company
    from corporations c
   where c.is_active and c.id in (select public.my_corp_ids())
   order by c.sort_order, c.corp_code
$$;
revoke all on function public.my_switchable_corps() from public, anon;
grant execute on function public.my_switchable_corps() to authenticated, service_role;

create or replace function public.active_corp_get() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_row public.user_active_corp; v_corp uuid; v_mode text; v_reason text; v_name text; v_code text; v_can_all boolean := public.is_group_viewer();
begin
  if auth.uid() is null then return jsonb_build_object('mode','none'); end if;
  select * into v_row from user_active_corp where user_id = auth.uid();
  if found then
    if v_row.corporation_id is null then
      if v_can_all then v_mode := 'all'; v_reason := 'saved'; end if;
    elsif v_row.corporation_id in (select public.my_corp_ids()) then
      v_mode := 'corp'; v_corp := v_row.corporation_id; v_reason := 'saved';
    end if;
  end if;
  if v_mode is null then   -- 保存が無い／もう見られない法人 → 初期値（本部・社長=全グループ／それ以外=主な法人）
    if v_can_all then v_mode := 'all'; v_reason := 'default_group';
    else
      select uc.corporation_id into v_corp from user_corporations uc
       where uc.user_id = auth.uid() and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)
       order by uc.is_primary desc, uc.valid_from limit 1;
      v_mode := case when v_corp is null then 'none' else 'corp' end; v_reason := 'default_primary';
    end if;
  end if;
  if v_corp is not null then select corp_code, coalesce(display_name,name) into v_code, v_name from corporations where id = v_corp; end if;
  return jsonb_build_object('mode', v_mode, 'corporation_id', v_corp, 'corp_code', v_code, 'name', v_name,
                            'reason', v_reason, 'can_select_all', v_can_all);
end $$;
revoke all on function public.active_corp_get() from public, anon;
grant execute on function public.active_corp_get() to authenticated, service_role;

create or replace function public.active_corp_set(p_corporation_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corporation_id is null then
    if not public.is_group_viewer() then raise exception '「全グループ」は本部・社長だけが選べます'; end if;
  elsif p_corporation_id not in (select public.my_corp_ids()) then
    raise exception 'この法人は選べません';
  end if;
  insert into user_active_corp(user_id, corporation_id, updated_at) values (auth.uid(), p_corporation_id, now())
  on conflict (user_id) do update set corporation_id = excluded.corporation_id, updated_at = now();
  return public.active_corp_get();
end $$;
revoke all on function public.active_corp_set(uuid) from public, anon;
grant execute on function public.active_corp_set(uuid) to authenticated, service_role;

-- 本部の「法人別・未処理」（読み取りのみ・本部と社長だけ・自分が見られる法人の分だけ）
create or replace function public.hq_pending_by_corp()
returns table(corporation_id uuid, corp_code text, corp_name text, category text, category_label text,
              pending_count bigint, overdue_count bigint, oldest_due date)
language plpgsql stable security definer set search_path = public as $$
declare v_today date := (now() at time zone 'Asia/Tokyo')::date; v_prev text := to_char(((now() at time zone 'Asia/Tokyo')::date - interval '1 month'), 'YYYY-MM');
begin
  if not public.is_group_viewer() then return; end if;
  return query
  with mine as (select c.id, c.corp_code, coalesce(c.display_name, c.name) nm from corporations c where c.is_active and c.id in (select public.my_corp_ids())),
  inv as (
    select i.corporation_id cid, count(*) n, count(*) filter (where i.due_date < v_today) od, min(i.due_date) oldest
      from invoices i where i.invoice_status = 'draft' and coalesce(i.payment_status,'') <> 'paid' group by 1),
  pay as (
    select m.id cid, 1::bigint n, 0::bigint od, null::date oldest from mine m
     where exists (select 1 from payroll_finalized f where f.corporation_id = m.id)
       and not exists (select 1 from payroll_finalized f where f.corporation_id = m.id and f.year_month = v_prev)),
  xfer as (
    select b.corporation_id cid, count(*) n, count(*) filter (where b.scheduled_date < v_today) od, min(b.scheduled_date) oldest
      from payroll_transfer_batches b where b.status not in ('completed','cancelled','canceled') group by 1),
  appr as (
    select (select uc.corporation_id from user_corporations uc where uc.user_id = coalesce(a.user_id, a.requested_by)
              and uc.valid_from <= v_today and (uc.valid_to is null or uc.valid_to >= v_today) order by uc.is_primary desc limit 1) cid,
           count(*) n, count(*) filter (where a.stage_due_at < now()) od, min(a.stage_due_at::date) oldest
      from approval_cases a where a.status in ('pending','returned') group by 1),
  tsk as (
    select m.id cid, count(*) n, count(*) filter (where t.due_date < v_today) od, min(t.due_date) oldest
      from hq_tasks t join mine m on lower(replace(replace(t.corp,'-',''),' ','')) = m.corp_code
                                  or (t.corp = 'トーホー' and m.corp_code = 'toho')
     where t.deleted_at is null and t.status <> 'done' group by 1),
  allrows as (
    select 'invoice'::text k, '請求書の未処理'::text lb, cid, n, od, oldest from inv
    union all select 'payroll_unfinalized', '給与の未確定（先月分）', cid, n, od, oldest from pay
    union all select 'transfer_pending', '振込の未完了', cid, n, od, oldest from xfer
    union all select 'approval_pending', '承認待ち', cid, n, od, oldest from appr
    union all select 'hq_task_open', '本部タスク（未完了）', cid, n, od, oldest from tsk)
  select a.cid, coalesce(m.corp_code, '-'), coalesce(m.nm, '法人未設定'), a.k, a.lb, a.n, a.od, a.oldest
    from allrows a left join mine m on m.id = a.cid
   where a.n > 0 and (a.cid is null or m.id is not null)
   order by m.corp_code nulls last, a.k;
end $$;
revoke all on function public.hq_pending_by_corp() from public, anon;
grant execute on function public.hq_pending_by_corp() to authenticated, service_role;


create temp table res(k text, v text);
grant all on res to authenticated;
do $$
declare r record; j jsonb; n bigint; ok boolean;
begin
  -- 社長
  select id into r from users where role='CEO' and coalesce(is_active,true) limit 1;
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated;
  j := public.active_corp_get(); insert into res values ('ceo_default_mode', j->>'mode');
  select count(*) into n from public.my_switchable_corps(); insert into res values ('ceo_switchable', n::text);
  select count(*) into n from public.hq_pending_by_corp(); insert into res values ('ceo_pending_rows', n::text);
  select coalesce(sum(pending_count),0) into n from public.hq_pending_by_corp(); insert into res values ('ceo_pending_total', n::text);
  j := public.active_corp_set((select corporation_id from public.my_switchable_corps() limit 1)); insert into res values ('ceo_after_set', j->>'mode'||':'||coalesce(j->>'corp_code','-'));
  j := public.active_corp_set(null); insert into res values ('ceo_after_all', j->>'mode');
  reset role;
  -- 店員(AL): 全グループ不可・未処理は空・自分の法人以外は選べない
  select u.id into r from users u where u.role='AL' and coalesce(u.is_active,true) and exists (select 1 from user_corporations uc where uc.user_id=u.id) limit 1;
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated;
  j := public.active_corp_get(); insert into res values ('al_default', j->>'mode'||':'||coalesce(j->>'corp_code','-'));
  select count(*) into n from public.hq_pending_by_corp(); insert into res values ('al_pending_rows', n::text);
  begin perform public.active_corp_set(null); insert into res values ('al_set_all','NOT_BLOCKED'); exception when others then insert into res values ('al_set_all','blocked'); end;
  begin perform public.active_corp_set((select c.id from corporations c where c.id not in (select public.my_corp_ids()) limit 1)); insert into res values ('al_set_other','NOT_BLOCKED'); exception when others then insert into res values ('al_set_other','blocked'); end;
  reset role;
  -- 未ログイン相当(anon)は実行できない
  insert into res values ('anon_can_exec_pending', has_function_privilege('anon','public.hq_pending_by_corp()','execute')::text);
  insert into res values ('anon_can_exec_set', has_function_privilege('anon','public.active_corp_set(uuid)','execute')::text);
end $$;
select k, v from res order by k;
rollback;
