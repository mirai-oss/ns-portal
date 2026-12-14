-- テスト（本番上で取引内・最後に全部取り消し）
begin;
-- 未処理ダッシュボードに「入金の未確認」「取り込みの失敗」を足す（追加のみ）。
-- 入金の未確認 = 最新の入金チェック（毎日16時・Edge Function deposit-check）で「要確認」になった店舗の数（法人別）。結果は表 deposit_check_log に残す。
-- 取り込みの失敗 = 直近7日に動いた取り込みのうち、最新の実行が failed／partial のもの（法人の列が無いので「全社共通」に出す）。

create table if not exists public.deposit_check_log (
  check_date date not null,
  store_id uuid not null references public.stores(id),
  corporation_id uuid references public.corporations(id),
  mismatch boolean not null,
  deposit numeric,
  expected numeric,
  gap numeric,
  created_at timestamptz not null default now(),
  primary key (check_date, store_id)
);
alter table public.deposit_check_log enable row level security;
drop policy if exists deposit_check_log_group_select on public.deposit_check_log;
create policy deposit_check_log_group_select on public.deposit_check_log for select to authenticated
  using (public.is_group_viewer() and (corporation_id is null or corporation_id in (select public.my_corp_ids())));
-- 書き込みは Edge Function（サービス用の鍵）だけ。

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
  dep as (
    select l.corporation_id cid, count(*) n, 0::bigint od, min(l.check_date) oldest
      from deposit_check_log l
     where l.mismatch and l.check_date = (select max(x.check_date) from deposit_check_log x) group by 1),
  imp as (
    select null::uuid cid, count(*) n, 0::bigint od, min(r.started_at at time zone 'Asia/Tokyo')::date oldest
      from (select distinct on (job) job, status, started_at from import_runs
             where started_at > now() - interval '7 days' order by job, started_at desc) r
     where r.status in ('failed','partial')),
  allrows as (
    select 'invoice'::text k, '請求書の未処理'::text lb, cid, n, od, oldest from inv
    union all select 'payroll_unfinalized', '給与の未確定（先月分）', cid, n, od, oldest from pay
    union all select 'transfer_pending', '振込の未完了', cid, n, od, oldest from xfer
    union all select 'approval_pending', '承認待ち', cid, n, od, oldest from appr
    union all select 'hq_task_open', '本部タスク（未完了）', cid, n, od, oldest from tsk
    union all select 'deposit_check', '入金の未確認（最新の入金チェックで要確認）', cid, n, od, oldest from dep
    union all select 'import_failed', '取り込みの失敗（最新の実行が失敗・一部失敗）', cid, n, od, oldest from imp)
  select a.cid, coalesce(m.corp_code, case when a.k = 'import_failed' then 'common' else '-' end),
         coalesce(m.nm, case when a.k = 'import_failed' then '全社共通' else '法人未設定' end), a.k, a.lb, a.n, a.od, a.oldest
    from allrows a left join mine m on m.id = a.cid
   where a.n > 0 and (a.cid is null or m.id is not null)
   order by m.corp_code nulls last, a.k;
end $$;
revoke all on function public.hq_pending_by_corp() from public, anon;
grant execute on function public.hq_pending_by_corp() to authenticated, service_role;


create temp table res(k text, v text);
grant all on res to authenticated;
do $$
declare r record; n bigint; sid uuid; cid uuid;
begin
  select s.id, s.corporation_id into sid, cid from stores s where s.corporation_id is not null limit 1;
  insert into deposit_check_log(check_date, store_id, corporation_id, mismatch, deposit, expected, gap) values (current_date, sid, cid, true, 1000, 2000, -1000);
  select id into r from users where role='CEO' and coalesce(is_active,true) limit 1;
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated;
  insert into res select 'ceo_'||category||'_'||corp_code, pending_count::text from public.hq_pending_by_corp() where category in ('deposit_check','import_failed');
  select count(*) into n from deposit_check_log; insert into res values ('ceo_sees_deposit_log', n::text);
  reset role;
  select u.id into r from users u where u.role='AL' and coalesce(u.is_active,true) limit 1;
  perform set_config('request.jwt.claim.sub', r.id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role','authenticated')::text, true);
  set local role authenticated;
  select count(*) into n from deposit_check_log; insert into res values ('al_sees_deposit_log', n::text);
  select count(*) into n from public.hq_pending_by_corp(); insert into res values ('al_pending_rows', n::text);
  begin insert into deposit_check_log(check_date, store_id, mismatch) values (current_date, sid, true); insert into res values ('al_insert','NOT_BLOCKED'); exception when others then insert into res values ('al_insert','blocked'); end;
  reset role;
end $$;
select k, v from res order by k;
rollback;
