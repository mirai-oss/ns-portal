-- 【下書き】見張りを軽くする＋古い記録を消す、の試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）
--   流す時間: 混む時間（毎時00〜25分・9時台）を避ける。見張りを2回なめるので、重いときは1〜2分かかる。
--   期待: 赤い文章の「S1〜S9」「R1〜R4」がすべて OK。「前=○ms／後=○ms」は参考（後が速ければ効果あり）。
--   注意: 赤い文章が出るのが正常（最後に必ず失敗させて全部取り消すため）。実際には何も変わりません。
begin;
create temp table _t(k text, v text);
do $t$ declare t0 timestamptz := clock_timestamp(); j jsonb; begin
  j := public.monitor_check(false);                                   -- 変更前（今の版）の結果と時間
  insert into _t values ('old', j::text), ('old_ms', round(extract(epoch from (clock_timestamp() - t0)) * 1000)::text);
end $t$;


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


do $t$
declare v_res text := ''; v_old jsonb; v_new jsonb; v_ok boolean; t0 timestamptz; v_old_ms numeric; v_new_ms numeric;
  v_n integer; v_n2 integer; v_c_old integer; v_c_new integer; v_map jsonb; w record;
begin
  select v::jsonb into v_old from _t where k = 'old'; select v::numeric into v_old_ms from _t where k = 'old_ms';
  t0 := clock_timestamp(); v_new := public.monitor_check(false); v_new_ms := round(extract(epoch from (clock_timestamp() - t0)) * 1000);
  -- S1 監視の一覧と「止まっている／いない」が、変更前と同じ（新しく足した掃除の1件だけ増える）
  v_ok := not exists (
    select 1 from jsonb_array_elements(v_old -> 'items') o
     where not exists (select 1 from jsonb_array_elements(v_new -> 'items') n where n ->> 'key' = o ->> 'key' and (n ->> 'stale') = (o ->> 'stale')))
    and (select count(*) from jsonb_array_elements(v_new -> 'items')) = (select count(*) from jsonb_array_elements(v_old -> 'items')) + 1;
  v_res := v_res || 'S1=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S2 「最後に動いた時刻」が10分以内で一致（試験の間に動いた分の差だけ許す）
  v_ok := not exists (
    select 1 from jsonb_array_elements(v_old -> 'items') o join jsonb_array_elements(v_new -> 'items') n on n ->> 'key' = o ->> 'key'
     where (o ->> 'last_ok_at') is distinct from (n ->> 'last_ok_at')
       and (o ->> 'last_ok_at' is null or n ->> 'last_ok_at' is null
            or abs(extract(epoch from ((o ->> 'last_ok_at')::timestamptz - (n ->> 'last_ok_at')::timestamptz))) > 600));
  v_res := v_res || 'S2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S3 新しい版が遅くなっていない（参考の時間を出す）
  v_res := v_res || 'S3=' || case when v_new_ms <= v_old_ms + 2000 then 'OK' else 'NG' end || '（前=' || v_old_ms || 'ms／後=' || v_new_ms || 'ms） ';
  -- S4 定期実行ごとの「最後の成功」が、元の関数 monitor_last_ok と一致
  v_map := public.monitor_cron_last_ok_map(); v_ok := true;
  for w in select * from monitor_watch where enabled and source = 'cron' loop
    if (v_map ->> w.cron_jobname) is distinct from null and monitor_last_ok(w.key) is not null
       and abs(extract(epoch from ((v_map ->> w.cron_jobname)::timestamptz - monitor_last_ok(w.key)))) > 600 then v_ok := false; end if;
  end loop;
  v_res := v_res || 'S4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S5 古い記録の掃除（本物の行は1件も消さない作り）: 試験用の行を「11年前」で入れ、保存期間 3650 日で呼ぶ（本物でそれより古い行は無い）。
  --    11年前の行 12件・1日前の行 4件。5件ずつ×2回までなら 10件だけ消え、2件が残る（上限と小分けの確認）。続けて呼ぶと残り2件が消える。1日前の4件は消えない。
  --    通し番号（runid_seq）は postgres ロールでは使えないため、番号は自分で指定する（今ある最大の番号より十分大きい値。試験の最後に必ず全部取り消されるので本番には残らない）。
  insert into cron.job_run_details (runid, jobid, job_pid, database, username, command, status, return_message, start_time, end_time)
    select (select coalesce(max(runid), 0) from cron.job_run_details) + 1000000 + g, null, 0, 'postgres', 'postgres', '__retention_test_old__', 'succeeded', 'test', now() - interval '4015 days', now() - interval '4015 days' + interval '1 second' from generate_series(1, 12) g;
  insert into cron.job_run_details (runid, jobid, job_pid, database, username, command, status, return_message, start_time, end_time)
    select (select coalesce(max(runid), 0) from cron.job_run_details) + 2000000 + g, null, 0, 'postgres', 'postgres', '__retention_test_new__', 'succeeded', 'test', now() - interval '1 day', now() - interval '1 day' + interval '1 second' from generate_series(1, 4) g;
  v_n := public.cron_run_details_cleanup(interval '3650 days', 5, 2);
  select count(*) into v_c_old from cron.job_run_details where command = '__retention_test_old__';
  select count(*) into v_c_new from cron.job_run_details where command = '__retention_test_new__';
  v_ok := v_n = 10 and v_c_old = 2 and v_c_new = 4;
  v_n2 := public.cron_run_details_cleanup(interval '3650 days', 5, 2);
  select count(*) into v_c_old from cron.job_run_details where command = '__retention_test_old__';
  select count(*) into v_c_new from cron.job_run_details where command = '__retention_test_new__';
  v_ok := v_ok and v_n2 = 2 and v_c_old = 0 and v_c_new = 4;
  -- 既定の保存期間が 7 日であること（関数の引数の既定値を読んで確かめる）
  v_ok := v_ok and (select pg_get_function_arguments('public.cron_run_details_cleanup(interval, integer, integer)'::regprocedure)) like '%p_keep interval DEFAULT ''7 days''::interval%';
  v_res := v_res || 'S5=' || case when v_ok then 'OK' else 'NG' end || '（1回目=' || v_n || '件・2回目=' || v_n2 || '件） ';
  -- S6 保存期間が短すぎる指定は断る
  v_ok := false; begin perform public.cron_run_details_cleanup(interval '1 day'); exception when others then v_ok := sqlerrm like '%3日以上%'; end;
  v_res := v_res || 'S6=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S7 外から呼べない（anon・ログイン中の人）
  v_ok := not has_function_privilege('anon', 'public.cron_run_details_cleanup(interval, integer, integer)', 'execute')
      and not has_function_privilege('authenticated', 'public.cron_run_details_cleanup(interval, integer, integer)', 'execute')
      and not has_function_privilege('anon', 'public.monitor_cron_last_ok_map()', 'execute')
      and not has_function_privilege('authenticated', 'public.monitor_cron_last_ok_map()', 'execute')
      and not has_function_privilege('anon', 'public.monitor_check(boolean)', 'execute');
  v_res := v_res || 'S7=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S8 定期実行が登録され、見張りにも載った
  v_ok := exists (select 1 from cron.job where jobname = 'cron-run-details-cleanup' and schedule = '47 17 * * *')
      and exists (select 1 from monitor_watch where key = 'cron:cron-run-details-cleanup');
  v_res := v_res || 'S8=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S9 見張りの通知先・基準時間は変わっていない（掃除の1件以外の件数・基準が同じ）
  v_ok := (select count(*) from monitor_watch where enabled and key <> 'cron:cron-run-details-cleanup') = (select count(*) from jsonb_array_elements(v_old -> 'items'));
  v_res := v_res || 'S9=' || case when v_ok then 'OK' else 'NG' end || ' ';
  insert into _t values ('S', v_res);
end $t$;

-- ここから戻しの試験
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

do $t$
declare v_old jsonb; v_new jsonb; v_ok boolean; v_res text := ''; v_s text;
begin
  select v::jsonb into v_old from _t where k = 'old'; select v into v_s from _t where k = 'S';
  v_new := public.monitor_check(false);
  v_ok := not exists (select 1 from jsonb_array_elements(v_old -> 'items') o
     where not exists (select 1 from jsonb_array_elements(v_new -> 'items') n where n ->> 'key' = o ->> 'key' and (n ->> 'stale') = (o ->> 'stale')))
    and (select count(*) from jsonb_array_elements(v_new -> 'items')) = (select count(*) from jsonb_array_elements(v_old -> 'items'));
  v_res := v_res || 'R1=' || case when v_ok then 'OK' else 'NG' end || ' ';               -- 戻したあと、見張りが元どおり動く
  v_res := v_res || 'R2=' || case when to_regprocedure('public.monitor_cron_last_ok_map()') is null and to_regprocedure('public.cron_run_details_cleanup(interval, integer, integer)') is null then 'OK' else 'NG' end || ' ';
  v_res := v_res || 'R3=' || case when not exists (select 1 from cron.job where jobname = 'cron-run-details-cleanup') then 'OK' else 'NG' end || ' ';
  v_res := v_res || 'R4=' || case when not exists (select 1 from monitor_watch where key = 'cron:cron-run-details-cleanup') then 'OK' else 'NG' end || ' ';
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S9 と R1〜R4 がすべて OK なら合格）: % ／ %', v_s, v_res;
end $t$;
