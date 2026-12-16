-- テスト（取り消す前提・最後に全部ロールバック）: 準備確認の関数が、台帳から店ごとの系を引き、取込の成功で ready になるか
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
create temp table res(k text, v text);
grant all on res to authenticated;
-- 12/16 は夕方の取込が成功済み → 8店とも ready
insert into res select 'ready_20261216_true_count', count(*) filter (where ready)::text from public.deposit_check_readiness('2026-12-16');
insert into res select 'stores', count(*)::text from public.deposit_check_readiness('2026-12-16');
insert into res select 'feeds', coalesce(string_agg(login_group || '=' || n, ',' order by login_group), '') from (select login_group, count(*) n from public.deposit_check_readiness('2026-12-16') group by 1) x;
-- 取込の無い未来日 → 全店 取込待ち
insert into res select 'ready_future_false_count', count(*) filter (where not ready and reason = 'PayPay取込待ち')::text from public.deposit_check_readiness('2027-01-05');
-- 台帳に口座が無い店は「確認できない」（口座を一時的に無効化して確かめる）
update public.bank_accounts set is_active = false where bank_code = 'paypay' and store_id = (select store_id from public.deposit_check_config where enabled limit 1);
insert into res select 'no_ledger_unverifiable', count(*)::text from public.deposit_check_readiness('2026-12-16') where reason like '%確認できない%';
-- 対応表に無い系は「確認できない」
delete from public.deposit_check_feed_jobs where login_group = 'paypayB';
insert into res select 'no_job_unverifiable', count(*)::text from public.deposit_check_readiness('2026-12-16') where reason like '%確認できない%';
-- 権限: 一般ログインでは呼べない
set local role authenticated;
do $$ begin
  begin perform * from public.deposit_check_readiness('2026-12-16'); insert into res values ('authenticated_can_call','true');
  exception when insufficient_privilege then insert into res values ('authenticated_can_call','false'); end;
end $$;
reset role;
select k, v from res order by k;
rollback;
