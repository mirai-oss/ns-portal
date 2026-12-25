-- コース管理の第10段: 媒体で直接直された所・増えたコースに気づく（毎日の自動の読み取り）（2026-12-25）
-- 2026-12-24n_login_board.sql の後に流す。何度流しても同じ結果。戻し: 2026-12-25a_course_outside_rollback.sql
-- 24h・24i・24k・24l・24m は流し直さない。
begin;

-- 「管理システムに無いコース」のうち、知らせなくてよい物の番号
alter table public.crs_media_accounts add column if not exists hidden_nos text[] not null default '{}';

-- 使っている看板の全部に、読み取りを1件ずつ頼む（読むだけ。媒体は変えない）。頼んだ人は空 = 自動
-- ログインに失敗している物は頼まない（違うパスワードで何度も試さない）。順番待ち・実行中があれば足さない
create or replace function public.crs_daily_read() returns integer
language plpgsql security definer set search_path = public, pg_temp
as $$
declare n integer;
begin
  insert into crs_push_jobs (account_id, kind, status)
  select a.id, 'read', 'queued'
    from crs_media_accounts a left join crs_media_logins l on l.id = a.login_id
   where a.is_active and a.media in ('tabelog','gnavi') and coalesce(l.status, 'ok') <> 'failed'
     and not exists (select 1 from crs_push_jobs j where j.account_id = a.id and j.kind = 'read' and j.status in ('queued','running'))
   order by a.media, a.id
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.crs_daily_read() from public, anon, authenticated;

-- 毎日 10:30（日本時間）。朝の予約の取り込み（6:00〜9:30）と重ならない時間
select cron.schedule('crs-daily-read', '30 1 * * *', $$select public.crs_daily_read()$$);

commit;
