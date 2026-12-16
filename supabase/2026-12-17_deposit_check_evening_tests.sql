-- テスト（取り消す前提・最後に全部ロールバック）
begin;
-- 1) その日の確認を「もう済ませた」印（1日1回だけ送るため）。書き込みはサービス権限だけ
--    status: ok=異常なしで送信なし／sent=Slackへ送った／duplicate=送信を試みたが同じ日の通知が既にあった（誰かが先に送った）／pre=適用前の日（追い確認の対象外にする印・送信なし）
create table if not exists public.deposit_check_runs (
  check_date date primary key,
  status text not null check (status in ('ok', 'sent', 'duplicate', 'pre')),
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

-- 2c) 取込結果の文章から「取り込めた店の名前」の一覧を取り出す（部分一致ではなく、区切り（、）で分けた名前の完全一致で見るため）。
--     対応する形: 「対象日2026-12-15 7店舗取込（鳥一代 新橋、鳥一代 恵比寿、…）」「対象日2026-12-15 1行 … 取込完了（店舗: 秋葉原 肉寿司）」。「未取込」より後ろは見ない。全角スペースは半角にそろえる。
create or replace function public.deposit_check_taken_names(p_detail text) returns text[]
language sql immutable as $$
  select coalesce(array_agg(btrim(replace(n, chr(12288), ' '))), '{}')
    from regexp_split_to_table(
           coalesce(substring(split_part(p_detail, '未取込', 1) from '[（(](?:店舗[:：] *)?([^）)]*)[）)]'), ''), '[、,，]') as n
   where btrim(n) <> ''
$$;

-- 3) 店ごとの「確認してよいか」。p_check_date = 確認する日（実行日の前日）。店名・系はここに書かない（台帳 bank_accounts と店名/別名から引く）。
--    bank_ready : その店の入金が入る取込（PayPay の夕方分）が、実行日（=確認日の翌日）の15:50以降に成功している。
--    cash_ready : その日の現金売上が経営ダッシュボードの元（kd）に入っている。次を全部満たす:
--      (a) 支払い・売上の取込が確認日の分を成功/一部成功で取り込み、その店の名前が「取り込めた店」の一覧に（完全一致で）載っている。
--      (b) そのあと kd_dashboard_daily_summary が計算し直されている（computed_at > 取込完了）。
--      (c) 【値で見分ける】その日の純売上が0より大きいのに現金売上がちょうど0で、その日に入金がある店は「現金売上が0のまま」＝BigQuery同期が間に合っていない疑いとして保留
--          （kd の計算より手前の BigQuery 同期の成功記録はDBから読めないため、値で判断する。2026-12-16 11:43 の誤通知がこの形）。入金が無い日は、現金0でも誤ったずれは出ないので止めない。
--    waitable   : 待てば直る保留か（取込待ち・反映待ち・現金0のまま=true／口座の登録なし・対応表なし=false）。
create or replace function public.deposit_check_readiness(p_check_date date)
returns table (store_id uuid, login_group text, import_job text, bank_ready boolean, cash_ready boolean, ready boolean, waitable boolean, reason text)
language sql stable security definer set search_path = public as $$
  with base as (
    select c.store_id,
           ba.login_group, j.import_job,
           ((p_check_date + 1)::timestamp at time zone 'Asia/Tokyo') as run_day_start,
           array(select btrim(replace(s.name, chr(12288), ' ')) from stores s where s.id = c.store_id
                 union select btrim(replace(a.alias, chr(12288), ' ')) from store_aliases a where a.store_id = c.store_id) as names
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
               and public.deposit_check_taken_names(r.detail::text) && b.names
             order by r.finished_at desc limit 1) as feed_done,
           (select d.computed_at from kd_dashboard_daily_summary d where d.store_id = b.store_id and d.period_date = p_check_date) as kd_computed,
           (select coalesce(d.net_sales, 0) > 0 and coalesce(d.cash, 0) = 0 from kd_dashboard_daily_summary d where d.store_id = b.store_id and d.period_date = p_check_date) as sales_pos_cash_zero,
           coalesce((select dd.amount from kd_deposit_daily dd where dd.store_id = b.store_id and dd.deposit_date = p_check_date), 0) as dep_amount
      from base b
  ), y as (
    select x.*, (x.feed_done is not null and x.kd_computed is not null and x.kd_computed > x.feed_done and not (coalesce(x.sales_pos_cash_zero, false) and x.dep_amount > 0)) as cash_ok
      from x
  )
  select y.store_id, y.login_group, y.import_job, y.bank_ready, y.cash_ok, (y.bank_ready and y.cash_ok), (y.login_group is not null and y.import_job is not null),
         case when y.login_group is null then '口座の登録が見つからない（確認できない）'
              when y.import_job is null then '取込の対応が未登録（確認できない）'
              when not y.bank_ready then 'PayPay取込待ち'
              when y.feed_done is null then '現金売上がまだ（支払い取込が未実施または見送り）'
              when y.kd_computed is null or y.kd_computed <= y.feed_done then '現金売上の反映待ち'
              when coalesce(y.sales_pos_cash_zero, false) and y.dep_amount > 0 then '現金売上が0のまま（反映待ちの可能性）'
              else null end
    from y
$$;
revoke all on function public.deposit_check_readiness(date) from public, anon, authenticated;
grant execute on function public.deposit_check_readiness(date) to service_role;
revoke all on function public.deposit_check_taken_names(text) from public, anon, authenticated;
grant execute on function public.deposit_check_taken_names(text) to service_role;


create temp table res(k text, v text);
grant all on res to authenticated;
-- T1 12/15 分: 夕方の取込・支払い取込・kd 反映が済んでいる → 8店とも ready（現金0のままの店なし）
insert into res select 'T1 stores', count(*)::text from public.deposit_check_readiness('2026-12-15');
insert into res select 'T1 ready_all', count(*) filter (where ready)::text from public.deposit_check_readiness('2026-12-15');
insert into res select 'T1 feeds', string_agg(login_group || '=' || n, ',' order by login_group) from (select login_group, count(*) n from public.deposit_check_readiness('2026-12-15') group by 1) x;
-- T2 【12/16 11:43 の再現（司令塔の指摘）】取込10:00完了・kd 10:14 再計算済み・でも現金売上は0のまま（BigQuery同期が未）→ 保留「現金売上が0のまま」
update public.kd_dashboard_daily_summary set cash = 0, computed_at = timestamptz '2026-12-16 10:14:00+09'
 where period_date = '2026-12-15' and store_id in (select store_id from public.deposit_check_config where enabled);
update public.import_runs set started_at = timestamptz '2026-12-16 09:57:00+09', finished_at = timestamptz '2026-12-16 10:00:00+09'
 where job in (select import_job from public.deposit_check_cash_jobs) and started_at >= timestamptz '2026-12-16 00:00:00+09' and started_at < timestamptz '2026-12-17 00:00:00+09';
insert into res select 'T2 held_cash_zero', count(*) filter (where not ready and waitable and reason like '現金売上が0のまま%')::text from public.deposit_check_readiness('2026-12-15');
insert into res select 'T2 ready_among_stores_with_deposit', count(*) filter (where ready)::text from public.deposit_check_readiness('2026-12-15') r join public.kd_deposit_daily dd on dd.store_id = r.store_id and dd.deposit_date = '2026-12-15' and dd.amount > 0;
-- T3 kd がまだ古い（取込より前の計算）→ 「現金売上の反映待ち」
update public.kd_dashboard_daily_summary set computed_at = timestamptz '2026-12-16 09:00:00+09' where period_date = '2026-12-15' and store_id in (select store_id from public.deposit_check_config where enabled);
insert into res select 'T3 held_waiting_reflect', count(*) filter (where not ready and waitable and reason = '現金売上の反映待ち')::text from public.deposit_check_readiness('2026-12-15');
-- T4 支払い取込の実行記録が無い（見送り・未実施）→ 「現金売上がまだ」
delete from public.import_runs where job in (select import_job from public.deposit_check_cash_jobs) and started_at >= timestamptz '2026-12-16 00:00:00+09' and started_at < timestamptz '2026-12-17 00:00:00+09';
insert into res select 'T4 held_cash_not_yet', count(*) filter (where not ready and waitable and reason like '現金売上がまだ%')::text from public.deposit_check_readiness('2026-12-15');
-- T5 取込の無い日（未来）→ 全店「PayPay取込待ち」
insert into res select 'T5 future_wait', count(*) filter (where not ready and waitable and reason = 'PayPay取込待ち')::text from public.deposit_check_readiness('2027-01-05');
-- T6 台帳に口座が無い店・対応表に無い系 → 待っても直らない保留(waitable=false)
update public.bank_accounts set is_active = false where bank_code = 'paypay' and store_id = (select store_id from public.deposit_check_config where enabled limit 1);
delete from public.deposit_check_feed_jobs where login_group = 'paypayB';
insert into res select 'T6 unverifiable_not_waitable', count(*) filter (where not waitable and reason like '%確認できない%')::text from public.deposit_check_readiness('2026-12-15');
-- T7 名前の照合は完全一致（部分一致で別の店に当たらない）
insert into res select 'T7 taken_names', array_to_string(public.deposit_check_taken_names('対象日2026-12-15 2店舗取込（鳥一代 新橋、鶏武者　新横浜） ✅ ... 未取込: 本店'), '|');
insert into res select 'T7 short_alias_no_partial', (public.deposit_check_taken_names('対象日2026-12-15 1店舗取込（鳥一代 本店）') && array['本店'])::text;
insert into res select 'T7 zeroregi_format', array_to_string(public.deposit_check_taken_names('対象日2026-12-16 1行 ✅ 日別売上 取込完了（店舗: 秋葉原 肉寿司）'), '|');
-- T8 登録ずみの店名・別名の全部で、別の店と同じ名前（全角スペース・前後空白をそろえたあと）が無い
insert into res select 'T8 ambiguous_names', count(*)::text from (
  select btrim(replace(n, chr(12288), ' ')) as nn from (select name as n, id from public.stores union all select alias, store_id from public.store_aliases) u
  group by 1 having count(distinct id) > 1) z;
-- T9 一般ログインでは呼べない
set local role authenticated;
do $$ begin
  begin perform * from public.deposit_check_readiness('2026-12-15'); insert into res values ('T9 authenticated_can_call','true');
  exception when insufficient_privilege then insert into res values ('T9 authenticated_can_call','false'); end;
end $$;
reset role;
select k, v from res order by k;
rollback;
