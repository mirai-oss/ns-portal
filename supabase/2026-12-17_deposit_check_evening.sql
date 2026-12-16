-- 入金チェックを「DBの定期実行(pg_cron) → Edge Function deposit-check」に移す（担当A・2026-12-17・【下書き・未適用】）。
-- 時刻: 日本時間 17:00〜21:00 の毎時（UTC 8〜12時）。取込（PayPay 16:00/16:15）が済んだあとに、店ごとに確認する。送るのは1日1通まで、正常で保留も無い日は送らない。
-- 戻し: 2026-12-17_deposit_check_evening_ROLLBACK.sql（定期実行の解除＋関数・表の削除）。GitHub の定期実行(deposit-check.yml の cron)を外すのは、これを適用して動作を確かめたあと（別手順・手動実行は残す）。
begin;

-- 1) その日の確認を「もう済ませた」印（1日1回だけ送るため）。書き込みはサービス権限だけ
create table if not exists public.deposit_check_runs (
  check_date date primary key,
  status text not null check (status in ('ok', 'sent')),
  hold_stores int not null default 0,
  note text,
  finished_at timestamptz not null default now()
);
alter table public.deposit_check_runs enable row level security;  -- 方針（鍵）を付けない＝サービス権限以外は見えない・書けない

-- 2) 口座の台帳の「系」(bank_accounts.login_group) → その系の入金が入る取込ジョブ。対応が無い系の店は「確認できない」になる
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

-- 3) 店ごとの「確認してよいか」。店と系の対応は台帳(bank_accounts)から引く（ここには店名を書かない）。
--    ready = その系の夕方の取込が、実行日の15:50（日本時間）以降に成功している。台帳に口座が無い・対応表に無い店は ready=false で理由に「確認できない」。
create or replace function public.deposit_check_readiness(p_run_date date default (now() at time zone 'Asia/Tokyo')::date)
returns table (store_id uuid, login_group text, import_job text, ready boolean, reason text)
language sql stable security definer set search_path = public as $$
  select c.store_id, ba.login_group, j.import_job,
         (j.import_job is not null and exists (
            select 1 from import_runs r
             where r.job = j.import_job and r.status = 'success'
               and r.started_at >= ((p_run_date)::timestamp at time zone 'Asia/Tokyo') + interval '15 hours 50 minutes')) as ready,
         case when ba.login_group is null then '口座の登録が見つからない（確認できない）'
              when j.import_job is null then '取込の対応が未登録（確認できない）'
              when not exists (select 1 from import_runs r where r.job = j.import_job and r.status = 'success'
                                and r.started_at >= ((p_run_date)::timestamp at time zone 'Asia/Tokyo') + interval '15 hours 50 minutes')
                   then 'PayPay取込待ち'
              else null end as reason
    from deposit_check_config c
    left join lateral (select b.login_group from bank_accounts b
                        where b.store_id = c.store_id and b.is_active and b.bank_code = 'paypay'
                        order by b.updated_at desc limit 1) ba on true
    left join deposit_check_feed_jobs j on j.login_group = ba.login_group
   where c.enabled
$$;
revoke all on function public.deposit_check_readiness(date) from public, anon, authenticated;
grant execute on function public.deposit_check_readiness(date) to service_role;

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

-- 5) 定期実行の登録（日本時間 17〜21時の毎時）。【適用の最後に1回だけ】
select cron.schedule('deposit-check-evening', '0 8-12 * * *', 'select public.deposit_check_trigger()');

commit;
