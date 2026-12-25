-- 2026-12-25h を元に戻す（適用前の本番の中身）
begin;
alter policy tenant_gate_sf_payroll_sync on public.sf_payroll_sync using (((user_id = ( SELECT auth.uid() AS uid)) OR (contract_id IN ( SELECT my_contract_ids() AS my_contract_ids)) OR (user_id IN ( SELECT us.user_id
   FROM user_stores us
  WHERE (us.store_id IN ( SELECT my_assigned_store_ids() AS my_assigned_store_ids)))) OR (( SELECT is_group_viewer() AS is_group_viewer) AND (NOT (EXISTS ( SELECT 1
   FROM smaregi_contracts c
  WHERE (c.contract_id = sf_payroll_sync.contract_id)))))));
alter policy sel_dash_sales_daily on public.dash_sales_daily using ((my_role() <> all (array['AL','GAIHAN'])) and ((my_role() = any (array['CEO','HQ'])) or store_id = any (user_store_ids(auth.uid()))));
alter policy sel_dash_sales_target_daily on public.dash_sales_target_daily using ((my_role() <> all (array['AL','GAIHAN'])) and ((my_role() = any (array['CEO','HQ'])) or store_id = any (user_store_ids(auth.uid()))));
alter policy sel_dash_target_monthly on public.dash_target_monthly using ((my_role() <> all (array['AL','GAIHAN'])) and ((my_role() = any (array['CEO','HQ'])) or store_id = any (user_store_ids(auth.uid()))));
alter policy sel_manual_items on public.manual_items using (manual_can_edit(auth.uid(), store_id) or ((not hq_only) and (store_id is null or store_id = any (user_store_ids(auth.uid())))));
CREATE OR REPLACE FUNCTION public.can_view(p_viewer uuid, p_author uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v users%rowtype;
  a users%rowtype;
  po permission_overrides%rowtype;
  v_stores uuid[]; a_stores uuid[];
begin
  if p_viewer = p_author then return true; end if;
  select * into v from users where id = p_viewer;
  select * into a from users where id = p_author;
  if v.id is null or a.id is null then return false; end if;

  -- 社長は全員分
  if v.role = 'CEO' then return true; end if;

  -- v2.6.25 外販は自分のぶんだけ（他の人の日報は見えない）
  if v.role = 'GAIHAN' then return false; end if;
  -- 外販の日報は、社長・本部だけが見られる
  if a.role = 'GAIHAN' then return v.role = 'HQ'; end if;

  -- v2.6.28 本部・社長の日報は、社長だけが見られる（社長は上で true 済み）
  if a.role in ('HQ','CEO') then return false; end if;

  -- 社長による上書き設定
  select * into po from permission_overrides where role = v.role;
  if po.role is not null then
    if po.mode = 'all' then return true; end if;
    if po.mode = 'stores' and (user_store_ids(p_author) && po.store_ids) then return true; end if;
  end if;

  -- v2.6.28 部下は上長の日報を見られない（同格まではOK）
  if role_rank(a.role) > role_rank(v.role) then return false; end if;

  -- v2.6.28 同じ店舗なら全員分見られる（チーム長は担当店舗）
  -- 2026-09-10修正: チーム長は所属チーム（team_stores）だけでなく、本人の所属店舗
  -- （user_stores）も見る（所属チーム未設定・不完全でも動くように）
  if v.role = 'TEAM' then
    v_stores := team_store_ids(v.team_id) || user_store_ids(p_viewer);
  else
    v_stores := user_store_ids(p_viewer);
  end if;
  a_stores := user_store_ids(p_author);
  return v_stores && a_stores;
end $function$;

CREATE OR REPLACE FUNCTION public.notify_report(p_report uuid, p_updated boolean DEFAULT false)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r reports%rowtype; a users%rowtype; v_n int := 0; v_body text;
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  select * into r from reports where id = p_report;
  if not found then return 0; end if;
  if r.author_id <> auth.uid() then raise exception '権限がありません'; end if;
  select * into a from users where id = r.author_id;

  v_body := a.name || 'さん（' || case a.role
      when 'AL' then 'アルバイト' when 'SHAIN' then '社員' when 'TENCHO' then '店長'
      when 'TEAM' then 'チーム長' when 'HQ' then '本部' when 'CEO' then '社長'
      when 'GAIHAN' then '外販' else a.role end || '）が'
    || case when r.kind = 'weekly' then '週報' else '日報' end
    || case when p_updated then 'を修正しました' else 'を提出しました' end;

  -- 同じ日報の未読通知が残っていたら消してから作り直す
  -- （何度修正しても、受け取る人の未読は1件のまま溜まらない）
  delete from notifications
   where type in ('report_new','report_updated')
     and read_at is null
     and link->>'report_id' = r.id::text;

  insert into notifications (recipient_id, actor_id, type, body_i18n, link)
  select u.id, r.author_id,
         case when p_updated then 'report_updated' else 'report_new' end,
         jsonb_build_object('ja', v_body),
         jsonb_build_object('report_id', r.id)
    from users u
   where u.is_active
     and u.id <> r.author_id
     and can_view(u.id, r.author_id)
     and (   (a.role = 'AL'     and u.role in ('SHAIN','TENCHO'))
          or (a.role = 'SHAIN'  and u.role in ('TENCHO','TEAM'))
          or (a.role = 'TENCHO' and u.role = 'TEAM')
          or (a.role in ('TEAM','HQ') and u.role = 'CEO')
          or (a.role = 'GAIHAN' and u.role in ('HQ','CEO')) );
  get diagnostics v_n = row_count;
  return v_n;
end $function$;

CREATE OR REPLACE FUNCTION public.can_see_task(p_task uuid, p_user uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  t tasks%rowtype;
  u users%rowtype;
begin
  select * into t from tasks where id = p_task;
  select * into u from users where id = p_user;
  if t.id is null or u.id is null then return false; end if;
  if t.created_by = p_user or t.assignee_id = p_user then return true; end if;
  if u.role = 'CEO' then return true; end if;
  if u.role = 'TEAM' then
    return can_view(p_user, t.created_by) or (t.assignee_id is not null and can_view(p_user, t.assignee_id));
  end if;
  return false;
end;
$function$;

CREATE OR REPLACE FUNCTION public.my_assigned_store_ids()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select us.store_id from user_stores us where us.user_id = auth.uid()
  union
  select ts.store_id from team_stores ts join users u on u.team_id = ts.team_id where u.id = auth.uid()
$function$;

CREATE OR REPLACE FUNCTION public.export_allowed_store_ids(p_uid uuid DEFAULT auth.uid())
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select case
    when exists(
      select 1 from users u where u.id = p_uid and u.is_active and (u.is_master or u.role in ('CEO','HQ'))
    ) then (select coalesce(array_agg(id), array[]::uuid[]) from stores where is_active)
    when exists(
      select 1 from users u where u.id = p_uid and u.is_active and u.role = 'TEAM'
    ) then (
      select coalesce(array_agg(distinct ts.store_id), array[]::uuid[])
      from team_stores ts
      join users u on u.team_id = ts.team_id and u.id = p_uid
    )
    when exists(
      select 1 from users u where u.id = p_uid and u.is_active and u.role = 'TENCHO'
    ) then (
      select coalesce(array_agg(distinct us.store_id), array[]::uuid[])
      from user_stores us where us.user_id = p_uid
    )
    else array[]::uuid[]
  end;
$function$;

CREATE OR REPLACE FUNCTION public.bank_store_visible(p_store uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select coalesce(auth.role(), '') = 'service_role'
      or exists (
           select 1 from public.users u
            where u.id = auth.uid() and u.is_active
              and (
                    coalesce(u.is_master, false) or u.role = 'CEO'
                 or (u.role = 'HQ' and (public.bank_global_admin()
                                        or (p_store is not null and public.bank_corp_ok((select s.corporation_id from public.stores s where s.id = p_store)))))
                 or (p_store is not null
                     and ((u.role = 'TEAM'   and p_store = any (coalesce(public.team_store_ids(u.team_id), '{}'::uuid[]) || coalesce(public.user_store_ids(u.id), '{}'::uuid[])))
                       or (u.role in ('TENCHO', 'SHAIN') and p_store = any (coalesce(public.user_store_ids(u.id), '{}'::uuid[])))))))
$function$;

drop function public.can_view_assigned(uuid, uuid);
drop function public.my_view_store_ids();
drop function public.view_store_ids(uuid);
drop function public.my_own_store_ids();
commit;
