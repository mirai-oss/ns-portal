-- 入金チェックを「DBの定期実行(pg_cron) → Edge Function deposit-check」に移す（担当A・2026-12-17・【下書き・未適用】）。
-- 時刻: 日本時間 17:00〜21:00 の毎時（UTC 8〜12時）。店ごとに「PayPay取込（夕方）の成功」＋「その日の現金売上がkdに反映済み」を確かめてから確認する。
--       待てば直る保留がある間は21時台の最終回まで待つ（待っても直らない保留だけなら待たずに送る）。送るのは1日1通まで・正常で保留も無い日は送らない。
--       前日の印(deposit_check_runs)が無ければ、前日分(最大3日前まで)も確かめる。
-- 【併走しない】GitHub の定期実行(tori-dashboard の deposit-check.yml の cron)は、この適用と同じ日に外す（同じ dedupe_key で、早い誤った通知が先に送られ正しい17時以降の通知が捨てられるため）。
-- 戻し: 2026-12-17_deposit_check_evening_ROLLBACK.sql（定期実行の解除＋関数・表の削除）。戻したら、GitHub の deposit-check.yml の cron 行（'0 7 * * *'）も戻す。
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

-- 4) DBの定期実行から Edge を呼ぶ関数。合言葉は既存の app_secrets.notify_slack_secret を参照するだけ（新しい場所へ写さない）
create or replace function public.deposit_check_trigger() returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn   constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/deposit-check';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; v_req bigint;
begin
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if v_secret is null or length(trim(v_secret)) = 0 then
    raise warning 'deposit_check_trigger: app_secrets.notify_slack_secret が未設定';
    return;
  end if;
  select net.http_post(
    url := c_fn,
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', trim(v_secret)),
    body := jsonb_build_object('trigger', 'pg_cron'),
    timeout_milliseconds := 120000
  ) into v_req;
end $$;
revoke all on function public.deposit_check_trigger() from public, anon, authenticated;
grant execute on function public.deposit_check_trigger() to service_role;

-- 4b) 初回: 追い確認の対象外にする「適用前」の印（送信なし）。初回の対象日=適用日の前日。その3日前までを pre にして、過去分がまとめて出ないようにする
insert into public.deposit_check_runs (check_date, status, note)
select g::date, 'pre', '適用前の日（追い確認の対象外）'
  from generate_series(((now() at time zone 'Asia/Tokyo')::date - 4), ((now() at time zone 'Asia/Tokyo')::date - 2), interval '1 day') g
on conflict (check_date) do nothing;

-- 5) 定期実行の登録（日本時間 17〜21時の毎時）。【適用の最後に1回だけ】
select cron.schedule('deposit-check-evening', '0 8-12 * * *', 'select public.deposit_check_trigger()');

commit;
