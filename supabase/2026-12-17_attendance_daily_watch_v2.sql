-- 勤怠の毎朝の見張り v2（2026-12-17 担当D）  ※下書き・未適用・定期実行は作らない（再開は社長のOKの後）
-- v1 からの変更は3つだけ: ①月給の人を③（人件費が空）から除く ②文面（「賃金が未設定の可能性」をやめる） ③送り先を #勤怠確認 から、社長ご本人への個人あて（role='CEO'・Slack紐づけ済み）に変える。
--   送り先が見つからないときは、どこへも送らない（#勤怠確認 などへ代わりに出さない）。
-- 新しく見るのは4つだけ: ①日額2.5万円以上 ②前日より前で退勤なし ③人件費が空の行 ④月初の突合せ（差があるときだけ・月の1〜12日に毎朝・人×月で一度だけ）
--   ・取り込み時の見張り（12/3・取り込まなかった勤務を kintai.check へ）と、毎朝の異常チェック（1h以内/12h以上/24h超＝sf_attendance_alerts）で
--     すでに知らせた日は、①から外す（同じ件を2回知らせない）。
--   ・通知先は kintai.check（#勤怠確認）に毎朝まとめて1通。件があった日だけ。本部タスクは作らない。
--   ・Slack に金額は書かない。氏名・日付・店舗・理由と、管理システムの案内だけ。突合せは「差あり」と人数・時間だけ。
--   ・同じ件は、記録表（sf_attendance_watch_sent）で二度と知らせない（ただし、Slackに届いていなかった送信は、次回に出し直す）。直近30日だけ見る（遡りなし）。
--   ・p_send=false（既定）は、文面と件数を返すだけで、Slack へは送らず、記録表にも書かない（試験用）。
begin;

create table if not exists public.sf_attendance_watch_sent(
  dedupe_key text primary key,
  kind text not null,
  user_id uuid,
  work_date date,
  sent_at timestamptz not null default now(),
  status text not null default 'pending',   -- pending=送信を依頼した／sent=Slackへの到着を確認した／failed=届かなかった（2回までは次回に出し直す）
  delivery_key text,                        -- 通知の台帳（notification_deliveries）で結果を確かめるための dedupe_key
  tries int not null default 1              -- 送った回数（上限2回。無限に出し直さない）
);
alter table public.sf_attendance_watch_sent enable row level security;
revoke all on public.sf_attendance_watch_sent from public, anon, authenticated;
grant all on public.sf_attendance_watch_sent to service_role;
comment on table public.sf_attendance_watch_sent is '勤怠の毎朝の見張り（attendance_daily_watch）で知らせた件の記録。同じ件を二度知らせないため。サーバーのみ。';

-- 前回までの送信が Slack に届いたかを、消えない記録（通知の台帳 notification_deliveries）で確かめる。
--   台帳が sent → sent ／ failed → failed ／ 台帳に行が無い・途中のまま20時間たった → failed（「届いていない」と決めつけず、時間を置いてから）。
--   failed は、送った回数が2回未満なら次回に出し直す（tries<2）。2回送って届かなければ、そこで止める（gave_up として返す）。
create or replace function public.attendance_watch_reconcile()
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_retry int := 0; v_gave int := 0;
begin
  if not (public.onboarding_is_service() or auth.uid() is null and current_user in ('postgres','supabase_admin')) then
    raise exception '権限がありません（サーバーのみ）';
  end if;
  update sf_attendance_watch_sent w set status = 'sent'
   where w.status = 'pending' and w.delivery_key is not null
     and exists (select 1 from notification_deliveries d where d.dedupe_key = w.delivery_key and d.delivery_status in ('sent', 'updated'));
  with f as (
    update sf_attendance_watch_sent w set status = 'failed'
     where w.status = 'pending'
       and (exists (select 1 from notification_deliveries d where d.dedupe_key = w.delivery_key and d.delivery_status = 'failed')
            or (w.sent_at < now() - interval '20 hours'
                and not exists (select 1 from notification_deliveries d where d.dedupe_key = w.delivery_key and d.delivery_status in ('sent', 'updated'))))
    returning tries)
  select count(*) filter (where tries < 2), count(*) filter (where tries >= 2) into v_retry, v_gave from f;
  return jsonb_build_object('retry', v_retry, 'gave_up', v_gave);
end $$;
revoke all on function public.attendance_watch_reconcile() from public, anon, authenticated;
grant execute on function public.attendance_watch_reconcile() to service_role;

create or replace function public.attendance_daily_watch(p_send boolean default false, p_first_run boolean default false, p_today date default null)
returns jsonb language plpgsql security definer set search_path to 'public', 'net', 'extensions' as $$
declare
  c_fn   constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  c_url  constant text := 'https://mirai-oss.github.io/ns-portal/kintai.html';
  v_today date := coalesce(p_today, (now() at time zone 'Asia/Tokyo')::date);
  v_from date; v_text text := ''; v_secret text; v_sent boolean := false; v_n int := 0;
  r record; v_lines text; v_cnt int;
  n_high int := 0; n_noout int := 0; n_nocost int := 0; n_nowage int := 0; v_lines2 text := ''; v_cnt2 int := 0; v_to uuid; v_chan text; n_old16 int := 0; v_recon text := null; v_dk text; v_failed int := 0; v_gave int := 0; v_rc jsonb;
  keys text[] := '{}'; kinds text[] := '{}'; uids uuid[] := '{}'; dates date[] := '{}';
begin
  if not (public.onboarding_is_service() or auth.uid() is null and current_user in ('postgres','supabase_admin')) then
    raise exception '権限がありません（サーバーのみ）';
  end if;
  v_from := v_today - 30;
  -- 送り先: 社長ご本人（role='CEO'）の個人あて。Slack に紐づいていなければ送らない（代わりの部屋には出さない）
  select u.id into v_to from users u join user_slack us on us.user_id = u.id where u.role = 'CEO' order by u.id limit 1;
  v_chan := case when v_to is null then null else 'user:' || v_to end;

  -- 前回までの送信の到着を確かめる（Slackに届いていなければ、2回まで次回に出し直す）
  if p_send then
    v_rc := public.attendance_watch_reconcile();
    v_failed := (v_rc->>'retry')::int; v_gave := (v_rc->>'gave_up')::int;
  end if;

  -- ① 日額2.5万円以上（同じ日の人件費の合計）。すでにアラート（1h以内/12h以上/24h超）を出した日は外す
  v_lines := ''; v_cnt := 0;
  for r in
    with d as (
      select l.user_id, l.work_date, sum(coalesce(l.computed_cost, l.smaregi_estimate_cost, 0)) cost,
             string_agg(distinct s.name, '・') stores, (array_agg(l.store_id order by l.clock_in))[1] store1
        from labor_cost_daily l left join stores s on s.id = l.store_id
       where l.work_date between v_from and v_today - 1
       group by l.user_id, l.work_date)
    select d.*, u.name from d join users u on u.id = d.user_id
     where d.cost >= 25000
       and not exists (select 1 from sf_attendance_alerts a where a.user_id = d.user_id and a.work_date = d.work_date)
       and not exists (select 1 from sf_attendance_watch_sent w where w.dedupe_key = 'att_watch:high_pay:' || d.user_id || ':' || d.work_date and (w.status in ('pending', 'sent') or w.tries >= 2))
     order by d.work_date, u.name
  loop
    n_high := n_high + 1;
    if v_cnt < 25 then v_lines := v_lines || format(E'・%s／%s／%s　%s\n', r.name, to_char(r.work_date, 'FMMM/FMDD'), coalesce(r.stores, '-'), c_url || '?store=' || coalesce(r.store1::text, '') || '&date=' || r.work_date || '&user=' || r.user_id); v_cnt := v_cnt + 1; end if;
    keys := array_append(keys, ('att_watch:high_pay:' || r.user_id || ':' || r.work_date)::text); kinds := array_append(kinds, 'high_pay'::text); uids := array_append(uids, r.user_id); dates := array_append(dates, r.work_date);
  end loop;
  if n_high > 0 then v_text := v_text || format(E'*人件費がふだんより高い日（%s件）*\n%s%s\n', n_high, v_lines, case when n_high > v_cnt then format(E'ほか %s 件\n', n_high - v_cnt) else '' end); end if;

  -- ② 前日より前（2日以上前）の勤務で、退勤の打刻がない
  v_lines := ''; v_cnt := 0;
  for r in
    select l.user_id, l.work_date, u.name, s.name store, l.store_id
      from labor_cost_daily l join users u on u.id = l.user_id left join stores s on s.id = l.store_id
     where l.work_date between v_from and v_today - 2 and l.clock_out is null
       and not exists (select 1 from sf_attendance_watch_sent w where w.dedupe_key = 'att_watch:no_out:' || l.user_id || ':' || l.work_date and (w.status in ('pending', 'sent') or w.tries >= 2))
       and not exists (select 1 from sf_attendance_alerts a where a.labor_cost_daily_id = l.id)
     order by l.work_date, u.name
  loop
    n_noout := n_noout + 1;
    if v_cnt < 25 then v_lines := v_lines || format(E'・%s／%s／%s　%s\n', r.name, to_char(r.work_date, 'FMMM/FMDD'), coalesce(r.store, '-'), c_url || '?store=' || coalesce(r.store_id::text, '') || '&date=' || r.work_date || '&user=' || r.user_id); v_cnt := v_cnt + 1; end if;
    keys := array_append(keys, ('att_watch:no_out:' || r.user_id || ':' || r.work_date)::text); kinds := array_append(kinds, 'no_out'::text); uids := array_append(uids, r.user_id); dates := array_append(dates, r.work_date);
  end loop;
  if n_noout > 0 then v_text := v_text || format(E'*退勤の打刻がない勤務（%s件）*\n%s%s\n', n_noout, v_lines, case when n_noout > v_cnt then format(E'ほか %s 件\n', n_noout - v_cnt) else '' end); end if;

  -- ③ 人件費が空の行（退勤があり、働いた時間があるのに、人件費が入っていない＝管理システムで計算できていない）
  v_lines := ''; v_cnt := 0;
  for r in
    select l.user_id, l.work_date, u.name, s.name store, l.store_id, exists (select 1 from employee_wage_settings w where w.user_id = l.user_id) has_wage
      from labor_cost_daily l join users u on u.id = l.user_id left join stores s on s.id = l.store_id
     where l.work_date between v_from and v_today - 1 and l.clock_out is not null and coalesce(l.worked_minutes, 0) > 0
       and coalesce(l.computed_cost, l.smaregi_estimate_cost) is null
       and not public.labor_is_monthly(l.user_id, l.work_date)   -- 月給の人は日ごとの人件費が付かないのが正常（人件費は月の給与から入る）
       and not exists (select 1 from sf_attendance_watch_sent w where w.dedupe_key = 'att_watch:no_cost:' || l.user_id || ':' || l.work_date and (w.status in ('pending', 'sent') or w.tries >= 2))
     order by l.work_date, u.name
  loop
    if r.has_wage then n_nocost := n_nocost + 1; else n_nowage := n_nowage + 1; end if;
    if r.has_wage and v_cnt < 25 then v_lines := v_lines || format(E'・%s／%s／%s　%s\n', r.name, to_char(r.work_date, 'FMMM/FMDD'), coalesce(r.store, '-'), c_url || '?store=' || coalesce(r.store_id::text, '') || '&date=' || r.work_date || '&user=' || r.user_id); v_cnt := v_cnt + 1; end if;
    if not r.has_wage and v_cnt2 < 25 then v_lines2 := v_lines2 || format(E'・%s／%s／%s　%s\n', r.name, to_char(r.work_date, 'FMMM/FMDD'), coalesce(r.store, '-'), c_url || '?store=' || coalesce(r.store_id::text, '') || '&date=' || r.work_date || '&user=' || r.user_id); v_cnt2 := v_cnt2 + 1; end if;
    keys := array_append(keys, ('att_watch:no_cost:' || r.user_id || ':' || r.work_date)::text); kinds := array_append(kinds, 'no_cost'::text); uids := array_append(uids, r.user_id); dates := array_append(dates, r.work_date);
  end loop;
  if n_nocost > 0 then v_text := v_text || format(E'*人件費の計算が付いていない勤務（%s件）*\n%s%s\n', n_nocost, v_lines, case when n_nocost > v_cnt then format(E'ほか %s 件\n', n_nocost - v_cnt) else '' end); end if;
  if n_nowage > 0 then v_text := v_text || format(E'*賃金の設定が見当たらない人の勤務（%s件）*\n%s%s\n', n_nowage, v_lines2, case when n_nowage > v_cnt2 then format(E'ほか %s 件\n', n_nowage - v_cnt2) else '' end); end if;

  -- ④ 月初（1〜12日）の突合せ: 前月について、スマレジの給与取り込み（sf_payroll_sync）と管理システムの勤怠を比べる。
  --    ふだん0になる3つだけを見る（時間の合計の差は、スマレジ側の計算の違い（休憩・遅刻早退の控除など）で毎月必ず出るので見ない）:
  --    (1) 給与に勤務（0分超）があるのに、その月の勤怠が0行の人  (2) 出勤日数（10分以上の日）が、給与の契約別の日数より少ない人  (3) 勤務時間が給与の時間より少ない人
  --    給与の確定（翌月7〜11日ごろ）より前に気づけるよう、月の1〜12日に毎朝見る。同じ人の同じ月は、記録表の「人×月」の印で二度と知らせない。
  if extract(day from v_today) between 1 and 12 then
    declare v_ym text := to_char((date_trunc('month', v_today) - interval '1 month')::date, 'YYYY-MM'); v_a date := (v_ym || '-01')::date; v_c1 int; v_c2 int; v_c3 int; v_tot int; v_names text; rr record;
    begin
      create temp table if not exists _aw_recon(user_id uuid, f1 boolean, f2 boolean, f3 boolean) on commit drop;
      truncate _aw_recon;
      insert into _aw_recon
        with d as (select user_id, work_date, sum(worked_minutes) wm from labor_cost_daily where work_date >= v_a and work_date < v_a + interval '1 month' group by 1, 2),
             m as (select user_id, sum(wm) wm, count(*) filter (where wm >= 10) dd10 from d group by 1),
             p as (select user_id, sum(total_working_minutes) pm, max(working_day_count) pdmax from sf_payroll_sync where year_month = v_ym group by 1)
        select p.user_id, (coalesce(m.wm, 0) = 0 and p.pm > 0), (coalesce(m.wm, 0) > 0 and coalesce(m.dd10, 0) < p.pdmax), (coalesce(m.wm, 0) > 0 and coalesce(m.wm, 0) < p.pm)
          from p left join m on m.user_id = p.user_id
         where not exists (select 1 from sf_attendance_watch_sent w where w.dedupe_key = 'att_watch:recon:' || v_ym || ':' || p.user_id and (w.status in ('pending', 'sent') or w.tries >= 2));
      delete from _aw_recon where not (f1 or f2 or f3);
      select count(*) filter (where f1), count(*) filter (where f2), count(*) filter (where f3), count(*),
             (select string_agg(x.name, '・') from (select u.name from _aw_recon j join users u on u.id = j.user_id order by u.name limit 10) x)
        into v_c1, v_c2, v_c3, v_tot, v_names from _aw_recon;
      if coalesce(v_tot, 0) > 0 then
        v_recon := format(E'*月初の突合せ（%s）: 差あり（%s人）*\n・スマレジの給与には勤務があるのに、管理システムの勤怠がない: %s 人\n・出勤日数が、給与より少ない: %s 人\n・勤務時間が、給与より少ない: %s 人\n対象: %s\n詳しくは管理システムの勤怠・給与の画面で確認してください。\n', v_ym, v_tot, v_c1, v_c2, v_c3, v_names);
        v_text := v_text || v_recon;
        for rr in select user_id from _aw_recon loop
          keys := array_append(keys, ('att_watch:recon:' || v_ym || ':' || rr.user_id)::text); kinds := array_append(kinds, 'recon'::text); uids := array_append(uids, rr.user_id); dates := array_append(dates, null::date);
        end loop;
      end if;
    end;
  end if;

  -- 初回だけ: 過去に入った16時間以上の行（取り込み時の見張りができる前のもの）を件数だけ
  if p_first_run then
    select count(*) into n_old16 from labor_cost_daily l where l.work_date between v_from and v_today - 1 and coalesce(l.worked_minutes, 0) >= 960;
    if n_old16 > 0 then v_text := v_text || format(E'*参考（初回のみ）*: 直近30日に、16時間以上の勤務の行が %s 件あります（件数だけ・個別には知らせません）。\n', n_old16); end if;
  end if;

  v_n := n_high + n_noout + n_nocost + n_nowage + case when v_recon is not null then 1 else 0 end;
  if v_n = 0 then
    return jsonb_build_object('ok', true, 'items', 0, 'sent', false, 'text', null, 'high_pay', 0, 'no_clock_out', 0, 'no_cost', 0, 'no_wage', 0, 'to_kind', case when v_chan is null then 'none' else 'user_dm' end, 'to_count', case when v_chan is null then 0 else 1 end, 'recon', false, 'old16', n_old16, 'prev_failed', v_failed, 'gave_up', v_gave);
  end if;
  v_text := E'⚠️ *勤怠の確認が必要なものがあります*（毎朝のまとめ・社長だけに送っています）\n' || case when v_failed > 0 then E'（前回の送信が届いていなかったため、もう一度お知らせします）\n' else '' end || v_text || E'管理システム（勤怠）: ' || c_url;

  if p_send then
    if v_chan is null then raise exception '送り先（社長のSlack紐づけ）が見つかりません。どこへも送りません'; end if;
    select value into v_secret from app_secrets where key = 'notify_slack_secret';
    if v_secret is null or length(trim(v_secret)) = 0 then raise exception 'notify_slack_secret が未設定です'; end if;
    v_dk := 'att_watch:' || to_char(now() at time zone 'Asia/Tokyo', 'YYYYMMDD"T"HH24MISS');
    perform net.http_post(
      url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', trim(v_secret)),
      body := jsonb_build_object('action', 'send', 'channel_key', v_chan, 'text', v_text, 'event', 'attendance_daily_watch',
        'source', 'db:attendance_daily_watch', 'dedupe_key', v_dk, 'username', '勤怠確認', 'icon_emoji', ':warning:'),
      timeout_milliseconds := 30000);
    insert into sf_attendance_watch_sent(dedupe_key, kind, user_id, work_date, status, delivery_key, tries)
      select k, kd, u, d, 'pending', v_dk, 1 from unnest(keys, kinds, uids, dates) as t(k, kd, u, d)
      on conflict (dedupe_key) do update set status = 'pending', delivery_key = excluded.delivery_key, tries = sf_attendance_watch_sent.tries + 1, sent_at = now()
        where sf_attendance_watch_sent.status = 'failed' and sf_attendance_watch_sent.tries < 2;
    v_sent := true;
  end if;
  return jsonb_build_object('ok', true, 'items', v_n, 'sent', v_sent, 'text', v_text, 'high_pay', n_high, 'no_clock_out', n_noout, 'no_cost', n_nocost, 'no_wage', n_nowage, 'to_kind', case when v_chan is null then 'none' else 'user_dm' end, 'to_count', case when v_chan is null then 0 else 1 end, 'recon', v_recon is not null, 'old16', n_old16, 'prev_failed', v_failed, 'gave_up', v_gave);
end $$;
revoke all on function public.attendance_daily_watch(boolean, boolean, date) from public, anon, authenticated;
grant execute on function public.attendance_daily_watch(boolean, boolean, date) to service_role;
comment on function public.attendance_daily_watch(boolean, boolean, date) is '勤怠の毎朝の見張り（社長ご本人への個人あて・毎朝1通・件があった日だけ・金額は書かない）。p_send=false は文面を返すだけ。定期実行は別（社長のOKの後）。';

commit;
