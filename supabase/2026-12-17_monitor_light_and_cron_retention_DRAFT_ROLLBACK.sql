-- 【下書き】2026-12-17_monitor_light_and_cron_retention_DRAFT.sql の戻し（11/15版の monitor_check に戻し、追加した物を消す）
begin;
do $$ begin
  if exists (select 1 from cron.job where jobname = 'cron-run-details-cleanup') then perform cron.unschedule('cron-run-details-cleanup'); end if;
end $$;
delete from public.monitor_watch where key = 'cron:cron-run-details-cleanup';
create or replace function public.monitor_check(p_notify boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w record; v_last timestamptz; v_stale boolean; v_new text[] := '{}'; v_all jsonb := '[]'::jsonb; v_text text; v_h numeric;
begin
  if coalesce(current_setting('request.jwt.claims', true), '') <> '' and coalesce(current_setting('request.jwt.claims', true)::jsonb ->> 'role', '') <> 'service_role' then
    raise exception '権限がありません';
  end if;
  for w in select * from monitor_watch where enabled order by key loop
    v_last := monitor_last_ok(w.key);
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
drop function if exists public.cron_run_details_cleanup(interval, integer, integer);
drop function if exists public.monitor_cron_last_ok_map();
commit;
