-- 画面のリアルタイム更新: 入金管理の合図(ns:deposit / ns:deposit_note)は「社員以上」だけが受け取れるようにする（アルバイト=AL は受け取れない）（担当F）
-- 社長の指示: 「入金管理の合図は、社員以上に絞ってください（PA以外）」
-- 社員以上 = CEO / HQ / TEAM / TENCHO / SHAIN（＋マスター）。AL（アルバイト・PA）は、他の合図は今まで通り受け取れるが、この2つだけ受け取れない。
-- 前提: 2026-12-13_realtime_receive_internal_only.sql 適用済み（ns_rt_receive_allowed がある）
-- 戻し方: 2026-12-13_realtime_receive_deposit_staff_only_ROLLBACK.sql
create or replace function public.ns_rt_receive_allowed(p_topic text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case
    when auth.uid() is null then false
    when p_topic in ('ns:deposit', 'ns:deposit_note') then exists (       -- 入金管理: 社員以上（ALは不可）
      select 1 from public.users u
       where u.id = auth.uid() and u.is_active
         and (u.is_master or u.role in ('CEO','HQ','TEAM','TENCHO','SHAIN'))
    )
    when exists (
      select 1 from public.users u
       where u.id = auth.uid() and u.is_active
         and (u.is_master or u.role in ('CEO','HQ','TEAM','TENCHO','SHAIN','AL'))
    ) then true                                  -- 社内の有効なアカウントは ns: のそれ以外の話題すべて
    else false                                   -- 社外・役職なし・無効は何も届かない（話題ごとの許可は、ここに when を足す）
  end;
$$;
