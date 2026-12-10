-- 入金管理の数字の元データを「旧入金DB（BigQuery）」から「銀行台帳」へ切り替えるためのスイッチ（2026-12-10）
-- 状態: 下書き（本番未適用）。適用は社長の承認後。何度流しても同じ（再実行可）。
-- やること: 表 kd_source_flags を作り、deposit_source = 'legacy'（従来どおり）を1行入れる。値を変えるまで、動きは何も変わらない。
-- 切替: update public.kd_source_flags set value='ledger', reason='…', updated_at=now() where key='deposit_source';
-- 切戻: 同じ行を value='legacy' に戻す（次の集計更新から旧入金DBに戻る）。
-- 権限: 画面（anon・authenticated）からは読み書きできない。集計の関数（service_role）だけが読む。
create table if not exists public.kd_source_flags (
  key        text primary key check (key in ('deposit_source')),
  value      text not null check (value in ('legacy', 'ledger')),
  reason     text not null default '',
  updated_at timestamptz not null default now()
);
alter table public.kd_source_flags enable row level security;
revoke all on public.kd_source_flags from anon, authenticated;
grant select, insert, update on public.kd_source_flags to service_role;
insert into public.kd_source_flags (key, value, reason) values ('deposit_source', 'legacy', '初期値: 旧入金DB（BigQuery）')
  on conflict (key) do nothing;
