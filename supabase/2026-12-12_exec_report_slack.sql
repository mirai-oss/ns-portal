-- =============================================================
-- 役員日報を Slack へ（2026-12-12 担当B・社長依頼）【① 部品づくり。これだけでは通知先は変わらない】
--   ・exec_report_threads … 営業日ごとの親投稿の控え（1 営業日 × 1 チャンネル = 1 行）
--   ・exec_report_slack_send(...) … 日報を Edge Function exec-report-notify へ渡す（Lark の代わりの送り口）
--   ・notify_report_lark … 「Slack の日報ルートのときだけ」上の送り口を使う 1 か所を差し込む（Lark・Chatwork の分岐は今のまま）
--   このファイルを流しても、Slack のルートはまだ無効なので、動きは変わらない。切り替えは ② 2026-12-12_exec_report_slack_switch.sql
-- 順番: ① このファイル → Edge Function 2 つを配置（exec-report-notify・slack-interact）→ ② 切り替え
-- 公開リポジトリのため、氏名・Slack の ID は書かない（送り先は slack_channels の channel_key で指す）。
-- 戻し方: ② の「戻し」を先に流す。部品は残しても無害。差し込みを外すなら、末尾の「差し込みを外す」を流す。
-- 守り: 本番の notify_report_lark の今の定義を読み、差し込む 1 行が「ちょうど 1 か所」見つかったときだけ書き換える。違えば止まる（何も変えない）。
-- =============================================================

-- 1. 親投稿の控え
create table if not exists public.exec_report_threads (
  channel_key text not null,
  report_date date not null,
  parent_ts   text,
  created_at  timestamptz not null default now(),
  primary key (channel_key, report_date)
);
alter table public.exec_report_threads enable row level security;   -- 方針なし = サービスの鍵だけが読み書きできる
comment on table public.exec_report_threads is '役員日報の Slack 親投稿の控え（2026-12-12）。EF exec-report-notify が使う';

-- 2. 送り口: DB → Edge Function（notify_route_send の slack と同じ合言葉・同じ呼び方）
create or replace function public.exec_report_slack_send(p_report uuid, p_body text, p_channel_key text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'net', 'extensions'
as $function$
declare v_secret text;
  c_fn   constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/exec-report-notify';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';   -- 公開用（anon/publishable）キー。秘密ではない（notify_route_send と同じ）
begin
  begin
    select value into v_secret from app_secrets where key = 'notify_slack_secret';
    if v_secret is null or length(trim(v_secret)) = 0 then
      insert into lark_log(ok, message, detail) values (false, left(p_body,300), '役員日報→Slack: notify_slack_secret 未設定');
      return;
    end if;
    perform net.http_post(
      url := c_fn,
      headers := jsonb_build_object('Content-Type','application/json','apikey',c_anon,'Authorization','Bearer ' || c_anon,'x-notify-secret',trim(v_secret)),
      body := jsonb_build_object('op','send','report_id',p_report,'body',p_body,'channel_key',trim(p_channel_key))
    );
  exception when others then
    insert into lark_log(ok, message, detail) values (false, left(p_body,300), '役員日報→Slack: ' || SQLERRM);
  end;
end $function$;
revoke all on function public.exec_report_slack_send(uuid, text, text) from public, anon, authenticated;

-- 3. notify_report_lark に 1 か所だけ差し込む（本番の今の定義を読んで、そこだけ置き換える）
do $do$
declare v_def text; v_new text; v_n int;
  c_old constant text := 'perform notify_route_send(r.kind, r.webhook_url, p_body);';
  c_new constant text := $r$if r.kind = 'slack' and v_ev = 'report_daily' then
      perform exec_report_slack_send(p_report, p_body, r.webhook_url);   -- 2026-12-12 役員日報: Slack は親＋スレッド＋ボタンの形で出す
    else
      perform notify_route_send(r.kind, r.webhook_url, p_body);
    end if;$r$;
begin
  v_def := pg_get_functiondef('public.notify_report_lark(uuid,text)'::regprocedure);
  if position('exec_report_slack_send' in v_def) > 0 then raise notice 'すでに差し込み済み。何もしません'; return; end if;
  v_n := (length(v_def) - length(replace(v_def, c_old, ''))) / length(c_old);
  if v_n <> 1 then raise exception '停止: 差し込む 1 行が % か所見つかった（1 か所のはず）。本番の定義が想定と違うため、何も変えていません', v_n; end if;
  if position('v_ev' in v_def) = 0 or position('p_report' in v_def) = 0 then raise exception '停止: v_ev / p_report が定義に無い。何も変えていません'; end if;
  v_new := replace(v_def, c_old, c_new);
  execute v_new;
  raise notice '差し込みました';
end $do$;

-- 確認（読むだけ）:
--   select position('exec_report_slack_send' in pg_get_functiondef('public.notify_report_lark(uuid,text)'::regprocedure)) > 0 as 差し込み済み;
--   select to_regclass('public.exec_report_threads') is not null as 控えの表あり;
--
-- 【差し込みを外す】（戻したいときだけ）:
-- do $do$ declare v text; begin
--   v := pg_get_functiondef('public.notify_report_lark(uuid,text)'::regprocedure);
--   v := regexp_replace(v, 'if r\.kind = ''slack'' and v_ev = ''report_daily'' then\s+perform exec_report_slack_send\(p_report, p_body, r\.webhook_url\);[^\n]*\n\s+else\s+(perform notify_route_send\(r\.kind, r\.webhook_url, p_body\);)\s+end if;', '\1');
--   execute v; end $do$;
