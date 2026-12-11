-- =============================================================
-- 特定の人の日報を、個人 DM（親投稿＋スレッドのカード＋既読・リアクション・コメント）にも出す（2026-12-12 担当B・社長依頼）
--   ・exec_report_dm_targets … 「誰の日報を」「どこへ（user:<users.id>）」「親投稿の表題は」の登録（役職に関係なく、人で指定する）
--   ・exec_report_dm_send(...) … 日報を登録に従って EF exec-report-notify へ渡す
--   ・notify_report_lark … 末尾（return v_cnt; の直前）に 1 行だけ差し込む（本番の今の定義を読み、1 か所だけのときに書き換える）
-- 前提: 2026-12-12_exec_report_slack.sql を適用済み／EF exec-report-notify（個人 DM 対応版）を配置してから、登録（③）を流す
-- 公開リポジトリのため、氏名は書かない。登録の部分は伏せ字（【…】）のまま置き、実行するときだけ、チャットで渡す SQL の名前に置き換える。
--   伏せ字のまま流すと、下の守りで止まる（何も登録されない）。
-- 戻し方: update public.exec_report_dm_targets set is_active = false;（通知が止まる）。部品を外すなら末尾の「差し込みを外す」。
-- =============================================================

-- 1. 登録の表
create table if not exists public.exec_report_dm_targets (
  author_id   uuid not null references public.users(id) on delete cascade,   -- 日報を書く人
  channel_key text not null,                                                  -- 'user:<users.id>'（受け取る人の個人 DM）または slack_channels の channel_key
  label       text not null default '役員日報',                               -- 親投稿の表題（例: 「○○さんの日報」）
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  primary key (author_id, channel_key)
);
alter table public.exec_report_dm_targets enable row level security;           -- 方針なし = サービスの鍵だけが読み書きできる

-- 2. 送り口（登録に従う）
create or replace function public.exec_report_dm_send(p_report uuid, p_body text)
 returns integer
 language plpgsql
 security definer
 set search_path to 'public', 'net', 'extensions'
as $function$
declare v_secret text; t record; v_cnt int := 0;
  c_fn   constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/exec-report-notify';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';   -- 公開用（anon/publishable）キー。秘密ではない
begin
  if p_body is null or length(trim(p_body)) = 0 then return 0; end if;
  begin
    select value into v_secret from app_secrets where key = 'notify_slack_secret';
    for t in
      select d.channel_key, d.label
        from exec_report_dm_targets d join reports r on r.author_id = d.author_id
       where r.id = p_report and r.kind = 'daily' and d.is_active
    loop
      if v_secret is null or length(trim(v_secret)) = 0 then
        insert into lark_log(ok, message, detail) values (false, left(p_body,300), '日報の個人 DM: notify_slack_secret 未設定');
        return v_cnt;
      end if;
      perform net.http_post(
        url := c_fn,
        headers := jsonb_build_object('Content-Type','application/json','apikey',c_anon,'Authorization','Bearer ' || c_anon,'x-notify-secret',trim(v_secret)),
        body := jsonb_build_object('op','send','report_id',p_report,'body',left(p_body, 6000),'channel_key',t.channel_key,'label',t.label)
      );
      v_cnt := v_cnt + 1;
    end loop;
  exception when others then
    insert into lark_log(ok, message, detail) values (false, left(p_body,300), '日報の個人 DM: ' || SQLERRM);
  end;
  return v_cnt;
end $function$;
revoke all on function public.exec_report_dm_send(uuid, text) from public, anon, authenticated;

-- 3. notify_report_lark の末尾に 1 行だけ差し込む（本番の今の定義を読んで、そこだけ置き換える）
do $do$
declare v_def text; v_n int;
  c_old constant text := 'return v_cnt;';
  c_new constant text := E'v_cnt := v_cnt + exec_report_dm_send(p_report, p_body);   -- 2026-12-12 特定の人の日報を個人 DM にも（登録表 exec_report_dm_targets に従う）\n  return v_cnt;';
begin
  v_def := pg_get_functiondef('public.notify_report_lark(uuid,text)'::regprocedure);
  if position('exec_report_dm_send' in v_def) > 0 then raise notice 'すでに差し込み済み。何もしません'; return; end if;
  v_n := (length(v_def) - length(replace(v_def, c_old, ''))) / length(c_old);
  if v_n <> 1 then raise exception '停止: 差し込む位置が % か所見つかった（1 か所のはず）。何も変えていません', v_n; end if;
  if position('v_cnt' in v_def) = 0 or position('p_report' in v_def) = 0 then raise exception '停止: 想定と違う定義。何も変えていません'; end if;
  execute replace(v_def, c_old, c_new);
  raise notice '差し込みました';
end $do$;

-- 4. 登録（③）。伏せ字【…】を本物に置き換えて流す（チャットで渡す SQL は置き換え済み）。
--    受け取る人 = 有効な社長（role = CEO）がちょうど 1 人のときだけ。報告する人は、氏名がちょうど 1 人に一致するときだけ。
do $do$
declare v_author uuid; v_to uuid; v_n int;
begin
  select count(*) into v_n from public.users where role = 'CEO' and is_active;
  if v_n <> 1 then raise exception '停止: 有効な社長（CEO）が % 人（1 人のはず）', v_n; end if;
  select count(*) into v_n from public.users where name = '【報告する人の氏名】' and is_active;
  if v_n <> 1 then raise exception '停止: 「報告する人」が % 人に一致（1 人のはず。伏せ字のままの可能性）', v_n; end if;
  select id into v_author from public.users where name = '【報告する人の氏名】' and is_active;
  select id into v_to from public.users where role = 'CEO' and is_active;
  insert into public.exec_report_dm_targets(author_id, channel_key, label)
  values (v_author, 'user:' || v_to, '【報告する人の呼び名】さんの日報')
  on conflict (author_id, channel_key) do update set is_active = true, label = excluded.label;
end $do$;

-- 確認（読むだけ）:
--   select d.channel_key like 'user:%' as 個人DM, d.label, d.is_active from public.exec_report_dm_targets d;
--   select position('exec_report_dm_send' in pg_get_functiondef('public.notify_report_lark(uuid,text)'::regprocedure)) > 0 as 差し込み済み;
--
-- 【差し込みを外す】:
-- do $do$ declare v text; begin
--   v := pg_get_functiondef('public.notify_report_lark(uuid,text)'::regprocedure);
--   v := regexp_replace(v, 'v_cnt := v_cnt \+ exec_report_dm_send\(p_report, p_body\);[^\n]*\n\s+return v_cnt;', 'return v_cnt;');
--   execute v; end $do$;
