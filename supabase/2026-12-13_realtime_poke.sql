-- 画面のリアルタイム更新: 「保存が終わった画面が、合図だけを頼める窓口」ns_rt_poke（設計方針 8 章・社長OK済み）
-- 使う場面: 保存先がスプレッドシート(GAS経由)で、データベースの表の変更による合図が出ない項目（経営ダッシュボードの入金メモ・PL入力・目標など）。
-- 守ること:
--   ・頼めるのはログイン中の有効な利用者だけ（anon・PUBLIC は実行不可）。話題ごとに頼める役職を決める。
--   ・出せる話題は関数の中の一覧だけ（ns:presence: は不可・表の合図で足りている話題は入れない）。話題を足すときはこの関数に1行足す。
--   ・合図は中身なし。同じ話題が2秒以内に出ていたら出さない（サーバー側の出しすぎ止め・原子的）。合図の失敗は呼んだ側の保存を止めない。
--   ・画面から合図を直接送る口(broadcast の INSERT ポリシー)は作らない。search_path 固定。
-- 戻し方: 2026-12-13_realtime_poke_ROLLBACK.sql（関数と記録の表を消す）
create table if not exists public.ns_rt_poke_log (
  topic   text primary key,
  last_at timestamptz not null default now()
);
alter table public.ns_rt_poke_log enable row level security;       -- ポリシーを作らない＝直接は誰も読み書きできない（関数だけが触る）
revoke all on public.ns_rt_poke_log from public, anon, authenticated;

create or replace function public.ns_rt_poke(p_topic text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, realtime
as $$
declare
  v_ok   boolean;
  v_hit  text;
begin
  if auth.uid() is null then
    raise exception 'ns_rt_poke: login required' using errcode = '28000';
  end if;
  -- 話題ごとの「頼める人」（一覧に無い話題は不可。ns:presence: で始まる話題・表の合図の話題はここに入れない）
  v_ok := case p_topic
    when 'ns:deposit_note' then public._is_request_admin()   -- 入金メモ（社長・本部・マスター）
    when 'ns:pl'           then public._is_request_admin()   -- PL入力・広告費・広告売上・広告除外
    when 'ns:target'       then public._is_request_admin()   -- 目標・日別目標・週次
    else false
  end;
  if not coalesce(v_ok, false) then
    raise exception 'ns_rt_poke: not allowed' using errcode = '42501';
  end if;
  -- 同じ話題が2秒以内に出ていたら出さない（1回の文で原子的に判定）
  insert into public.ns_rt_poke_log as l (topic, last_at) values (p_topic, clock_timestamp())
  on conflict (topic) do update set last_at = excluded.last_at
    where l.last_at < clock_timestamp() - interval '2 seconds'
  returning l.topic into v_hit;
  if v_hit is null then
    return false;                                           -- 直前に出ているので今回は出さない（呼んだ側は何もしなくてよい）
  end if;
  begin
    perform realtime.send('{}'::jsonb, 'changed', p_topic, true);
  exception when others then
    return false;                                           -- 合図の失敗は呼んだ側を止めない
  end;
  return true;
end;
$$;

revoke all on function public.ns_rt_poke(text) from public, anon;
grant execute on function public.ns_rt_poke(text) to authenticated;
