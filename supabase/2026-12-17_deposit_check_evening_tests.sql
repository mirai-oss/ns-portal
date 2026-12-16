-- テスト（取り消す前提・最後に全部ロールバック）: 店ごとの準備確認（PayPay取込＋現金売上の反映）
begin;
-- 1) その日の確認を「もう済ませた」印（1日1回だけ送るため）。書き込みはサービス権限だけ
--    status: ok=異常なしで送信なし／sent=Slackへ送った／duplicate=送信を試みたが同じ日の通知が既にあった（誰かが先に送った）
create table if not exists public.deposit_check_runs (
  check_date date primary key,
  status text not null check (status in ('ok', 'sent', 'duplicate')),
  hold_stores int not null default 0,
  note text,
  finished_at timestamptz not null default now()
);
alter table public.deposit_check_runs enable row level security;  -- 方針（鍵）を付けない＝サービス権限以外は見えない・書けない

-- 2) 台帳の「系」(bank_accounts.login_group) → その系の入金が入る取込ジョブ。対応が無い系の店は「確認できない」になる
create table if not exists public.deposit_check_feed_jobs (
  login_group text primary key,
  import_job text not null,
  note text
);
alter table public.deposit_check_feed_jobs enable row level security;
insert into public.deposit_check_feed_jobs (login_group, import_job, note) values
  ('paypayA', 'paypay-bank-pm', 'PayPay銀行A系の夕方の取込（16:00）'),
  ('paypayB', 'paypay-bank-b-pm', 'PayPay銀行B系の夕方の取込（16:15）')
on conflict (login_group) do nothing;

-- 2b) 現金売上（支払い・日別売上）を取り込む仕事の一覧。その店の名前が「対象日 YYYY-MM-DD ○店舗取込（…）」に載っていれば、その店の現金売上は取り込み済み
create table if not exists public.deposit_check_cash_jobs (
  import_job text primary key,
  note text
);
alter table public.deposit_check_cash_jobs enable row level security;
insert into public.deposit_check_cash_jobs (import_job, note) values
  ('dinii-payment-ns', 'ダイニーの支払い取込（NS）'),
  ('dinii-payment-nstyle', 'ダイニーの支払い取込（N Style）'),
  ('zeroregi-akihabara', '秋葉原 肉寿司の日別売上取込')
on conflict (import_job) do nothing;

-- 3) 店ごとの「確認してよいか」。p_check_date = 確認する日（実行日の前日）。店名・系はここに書かない（台帳 bank_accounts と店名/別名から引く）。
--    bank_ready : その店の入金が入る取込（PayPay の夕方分）が、実行日（=確認日の翌日）の15:50以降に成功している。
--    cash_ready : その日の現金売上が経営ダッシュボードの元（kd）に反映済み＝(a)支払い・売上の取込が確認日の分を成功/一部成功で取り込み、その店が取込済みの側に載っていて、
--                 (b)そのあとに kd_dashboard_daily_summary が計算し直されている。「現金売上が本当に0」と「まだ届いていない」は、(a)で分ける
--                 （取込が済んでいて kd も更新済みなら、0は本当の0）。分けられない店は cash_ready=false（「現金売上がまだ」として保留）。
--    waitable   : 待てば直る保留か（取込待ち・反映待ち=true／口座の登録なし・対応表なし=false）。
create or replace function public.deposit_check_readiness(p_check_date date)
returns table (store_id uuid, login_group text, import_job text, bank_ready boolean, cash_ready boolean, ready boolean, waitable boolean, reason text)
language sql stable security definer set search_path = public as $$
  with base as (
    select c.store_id,
           ba.login_group, j.import_job,
           ((p_check_date + 1)::timestamp at time zone 'Asia/Tokyo') as run_day_start,
           array(select s.name from stores s where s.id = c.store_id
                 union select a.alias from store_aliases a where a.store_id = c.store_id) as names
      from deposit_check_config c
      left join lateral (select b.login_group from bank_accounts b
                          where b.store_id = c.store_id and b.is_active and b.bank_code = 'paypay'
                          order by b.updated_at desc limit 1) ba on true
      left join deposit_check_feed_jobs j on j.login_group = ba.login_group
     where c.enabled
  ), x as (
    select b.*,
           (b.import_job is not null and exists (
              select 1 from import_runs r
               where r.job = b.import_job and r.status = 'success'
                 and r.started_at >= b.run_day_start + interval '15 hours 50 minutes')) as bank_ready,
           (select r.finished_at from import_runs r
             where r.job in (select import_job from deposit_check_cash_jobs)
               and r.status in ('success', 'partial')
               and r.started_at >= b.run_day_start
               and r.detail::text like '%対象日' || to_char(p_check_date, 'YYYY-MM-DD') || '%'
               and exists (select 1 from unnest(b.names) nm where position(nm in split_part(r.detail::text, '未取込', 1)) > 0)
             order by r.finished_at desc limit 1) as feed_done
      from base b
  )
  select x.store_id, x.login_group, x.import_job, x.bank_ready,
         (x.feed_done is not null and exists (select 1 from kd_dashboard_daily_summary d
                                               where d.store_id = x.store_id and d.period_date = p_check_date and d.computed_at > x.feed_done)) as cash_ready,
         (x.bank_ready and x.feed_done is not null and exists (select 1 from kd_dashboard_daily_summary d
                                               where d.store_id = x.store_id and d.period_date = p_check_date and d.computed_at > x.feed_done)) as ready,
         (x.login_group is not null and x.import_job is not null) as waitable,
         case when x.login_group is null then '口座の登録が見つからない（確認できない）'
              when x.import_job is null then '取込の対応が未登録（確認できない）'
              when not x.bank_ready then 'PayPay取込待ち'
              when x.feed_done is null then '現金売上がまだ（支払い取込が未実施または見送り）'
              when not exists (select 1 from kd_dashboard_daily_summary d where d.store_id = x.store_id and d.period_date = p_check_date and d.computed_at > x.feed_done)
                   then '現金売上の反映待ち'
              else null end as reason
    from x
$$;
revoke all on function public.deposit_check_readiness(date) from public, anon, authenticated;
grant execute on function public.deposit_check_readiness(date) to service_role;
create temp table res(k text, v text);
grant all on res to authenticated;
-- (1) 12/15 分: 夕方の取込・支払い取込・kd 反映が済んでいる → 8店とも ready
insert into res select 'T1 stores', count(*)::text from public.deposit_check_readiness('2026-12-15');
insert into res select 'T1 ready_all', count(*) filter (where ready)::text from public.deposit_check_readiness('2026-12-15');
insert into res select 'T1 feeds', string_agg(login_group || '=' || n, ',' order by login_group) from (select login_group, count(*) n from public.deposit_check_readiness('2026-12-15') group by 1) x;
-- (2) 12/16 11:43 の再現: 支払い取込は済んでいたが kd が古かった（反映前）→ 保留「現金売上の反映待ち」
update public.kd_dashboard_daily_summary set computed_at = timestamptz '2026-12-16 09:00:00+09' where period_date = '2026-12-15' and store_id in (select store_id from public.deposit_check_config where enabled);
insert into res select 'T2 held_waiting_reflect', count(*) filter (where not ready and waitable and reason = '現金売上の反映待ち')::text from public.deposit_check_readiness('2026-12-15');
-- (3) 支払い取込の実行記録が無い（見送り・未実施）→ 保留「現金売上がまだ」
delete from public.import_runs where job in (select import_job from public.deposit_check_cash_jobs) and started_at >= timestamptz '2026-12-16 00:00:00+09' and started_at < timestamptz '2026-12-17 00:00:00+09';
insert into res select 'T3 held_cash_not_yet', count(*) filter (where not ready and waitable and reason like '現金売上がまだ%')::text from public.deposit_check_readiness('2026-12-15');
-- (4) 取込の無い日（未来）→ 全店「PayPay取込待ち」（待てば直る）
insert into res select 'T4 future_wait', count(*) filter (where not ready and waitable and reason = 'PayPay取込待ち')::text from public.deposit_check_readiness('2027-01-05');
-- (5) 台帳に口座が無い店・対応表に無い系 → 待っても直らない保留(waitable=false)「確認できない」
update public.bank_accounts set is_active = false where bank_code = 'paypay' and store_id = (select store_id from public.deposit_check_config where enabled limit 1);
delete from public.deposit_check_feed_jobs where login_group = 'paypayB';
insert into res select 'T5 unverifiable_not_waitable', count(*) filter (where not waitable and reason like '%確認できない%')::text from public.deposit_check_readiness('2026-12-15');
-- (6) 一般ログインでは呼べない
set local role authenticated;
do $$ begin
  begin perform * from public.deposit_check_readiness('2026-12-15'); insert into res values ('T6 authenticated_can_call','true');
  exception when insufficient_privilege then insert into res values ('T6 authenticated_can_call','false'); end;
end $$;
reset role;
select k, v from res order by k;
rollback;
