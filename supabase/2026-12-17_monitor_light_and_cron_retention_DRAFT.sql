-- 【下書き・まだ流していない】見張り（monitor_check）を軽くする＋定期実行の古い記録を7日で消す（2026-12-17・担当B・司令塔の依頼）
--   背景: 見張りは毎時、監視の数（約12）だけ cron.job_run_details を全部なめており、1回11〜31秒かかっている（12/15以降）。
--         この記録の表は古い記録を消す仕組みが無く、増え続けている。ディスクの「速く使える枠」を減らす読み込みの一つと見ている。
--   やること: ①定期実行の最後の成功を1回で返す関数 monitor_cron_last_ok_map() を足す ②monitor_check をそれを使う形に（結果は同じ）
--            ③古い記録を消す関数 cron_run_details_cleanup() と、毎日 02:47（日本時間）の定期実行 cron-run-details-cleanup を足す ④その定期実行も見張りに登録する
--   変えないもの: 見張りの対象・基準時間・通知先・monitor_last_ok・他の定期実行。
--   戻し方: 2026-12-17_monitor_light_and_cron_retention_DRAFT_ROLLBACK.sql（11/15版の monitor_check に戻し、追加した物を消す。消した古い記録は戻らない＝試験前から不要なもの）
begin;

create or replace function public.monitor_cron_last_ok_map()
returns jsonb language sql stable security definer set search_path = public, cron as $$
  select coalesce(jsonb_object_agg(s.jobname, s.last_ok), '{}'::jsonb)
    from (select j.jobname, max(d.start_time) filter (where d.status = 'succeeded') as last_ok
            from cron.job j join cron.job_run_details d on d.jobid = j.jobid
           group by j.jobname) s
$$;
revoke all on function public.monitor_cron_last_ok_map() from public, anon, authenticated;
grant execute on function public.monitor_cron_last_ok_map() to service_role;

create or replace function public.monitor_check(p_notify boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w record; v_map jsonb; v_last timestamptz; v_stale boolean; v_new text[] := '{}'; v_all jsonb := '[]'::jsonb; v_text text; v_h numeric;
begin
  if coalesce(current_setting('request.jwt.claims', true), '') <> '' and coalesce(current_setting('request.jwt.claims', true)::jsonb ->> 'role', '') <> 'service_role' then
    raise exception '権限がありません';
  end if;
  v_map := public.monitor_cron_last_ok_map();   -- 定期実行の「最後の成功」を記録の表から1回で取る（以前は監視の数だけ全部なめていた）
  for w in select * from monitor_watch where enabled order by key loop
    if w.source = 'cron' then v_last := nullif(v_map ->> w.cron_jobname, '')::timestamptz; else v_last := monitor_last_ok(w.key); end if;
    -- 一度も記録が無いものは、登録した時刻から数える（登録した直後に「停止」としない）
    v_stale := coalesce(v_last, w.created_at) < now() - make_interval(mins => w.max_silence_minutes);
    v_h := round((extract(epoch from (now() - coalesce(v_last, w.created_at))) / 3600)::numeric, 1);
    v_all := v_all || jsonb_build_object('key', w.key, 'label', w.label, 'last_ok_at', v_last, 'hours', v_h, 'stale', v_stale);
    if v_stale and (w.alerted_at is null or w.alerted_at < now() - interval '24 hours') then
      v_new := v_new || format('・%s（最後に動いたのは %s 時間前・基準 %s 時間）', w.label, v_h, round(w.max_silence_minutes / 60.0, 1));
    end if;
    if p_notify then
      update monitor_watch set
        last_ok_at = case when source = 'beat' then last_ok_at else v_last end, checked_at = now(),
        state = case when v_stale then 'stale' else 'ok' end,
        stale_since = case when v_stale then coalesce(stale_since, now()) else null end,
        alerted_at = case when not v_stale then null
                          when alerted_at is null or alerted_at < now() - interval '24 hours' then now() else alerted_at end,
        updated_at = now()
      where key = w.key;
    end if;
  end loop;
  if array_length(v_new, 1) > 0 then
    v_text := format('⚠️ システム障害｜監視の停止｜%s 件', array_length(v_new, 1)) || E'\n' || array_to_string(v_new, E'\n')
      || E'\n止まっている処理を確認してください。復旧すると、この知らせは自動で止まります（同じ停止は 24 時間に 1 回だけ知らせます）。';
    if p_notify then
      begin perform notify_route_send('slack', 'hq.dev_system', v_text); exception when others then null; end;
    end if;
  end if;
  return jsonb_build_object('ok', true, 'notified', p_notify and array_length(v_new, 1) > 0, 'new_stale', coalesce(array_length(v_new, 1), 0), 'text', v_text, 'items', v_all);
end $$;
revoke all on function public.monitor_check(boolean) from public, anon, authenticated;
grant execute on function public.monitor_check(boolean) to service_role;

-- 古い実行記録を消す（既定: 7日より古いものを、5,000件ずつ最大10回＝1回の実行で最大5万件）
create or replace function public.cron_run_details_cleanup(p_keep interval default interval '7 days', p_batch integer default 5000, p_max_batches integer default 10)
returns integer language plpgsql security definer set search_path = public, cron as $$
declare n integer := 0; k integer; i integer := 0;
begin
  if p_keep < interval '3 days' then raise exception '保存期間は3日以上にしてください'; end if;
  if p_batch < 1 or p_max_batches < 1 then raise exception '件数は1以上にしてください'; end if;
  loop
    delete from cron.job_run_details
     where runid in (select runid from cron.job_run_details where coalesce(end_time, start_time) < now() - p_keep order by runid limit p_batch);
    get diagnostics k = row_count;
    n := n + k; i := i + 1;
    exit when k < p_batch or i >= p_max_batches;
  end loop;
  return n;
end $$;
revoke all on function public.cron_run_details_cleanup(interval, integer, integer) from public, anon, authenticated;
grant execute on function public.cron_run_details_cleanup(interval, integer, integer) to service_role;
comment on function public.cron_run_details_cleanup(interval, integer, integer) is 'cron.job_run_details の古い記録を、保存期間（既定7日・3日未満は断る）より古いものだけ小分けで消す。注意: 見張り(monitor_watch)に、許される間隔が保存期間より長い定期実行（週1回・月1回など）を足すときは、先に保存期間をそれより長くすること（さもないと最後の成功の記録が消え、止まったと誤って知らせる）。';

do $$ begin
  if exists (select 1 from cron.job where jobname = 'cron-run-details-cleanup') then perform cron.unschedule('cron-run-details-cleanup'); end if;
  perform cron.schedule('cron-run-details-cleanup', '47 17 * * *', 'select public.cron_run_details_cleanup()');   -- 17:47 UTC = 02:47 JST（ほかの定期実行が無い時間）
end $$;

-- 新しい定期実行も見張りに登録（1日1回なので26時間）
insert into public.monitor_watch(key, label, source, cron_jobname, max_silence_minutes, note) values
  ('cron:cron-run-details-cleanup', '定期実行の古い記録の掃除', 'cron', 'cron-run-details-cleanup', 1560, '1 日 1 回（02:47）。26 時間')
on conflict (key) do nothing;

commit;
