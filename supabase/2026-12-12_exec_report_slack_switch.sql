-- =============================================================
-- 役員日報の通知先を Lark → Slack に切り替える（2026-12-12 担当B・社長依頼）【② 切り替え】
-- 前提: ① 2026-12-12_exec_report_slack.sql を流した／Edge Function exec-report-notify と slack-interact を配置した
-- やること（1 回の実行で一緒に変わる。途中で止まれば何も変わらない）:
--   ・「役員チームの日報（Slack）」を有効にし、送り先を役員チャット（slack_channels の hq.exec）にする
--   ・「役員チームの日報」（Lark）を無効にする（削除はしない。戻せるように）
-- 送り先のチャンネル ID はこのファイルに書かない（すでに slack_channels に登録済みの hq.exec を使う）。
-- 戻し方（Lark に戻す）: 末尾の「戻し」を流す。
-- =============================================================
do $do$
declare v_ch text;
begin
  select slack_channel_id into v_ch from public.slack_channels where channel_key = 'hq.exec' and is_active;
  if coalesce(v_ch, '') = '' then raise exception '停止: slack_channels の hq.exec が使えません（未登録か無効）'; end if;
  if (select count(*) from public.lark_routes where name = '役員チームの日報（Slack）' and kind = 'slack') <> 1 then raise exception '停止: 「役員チームの日報（Slack）」の行が 1 件ではありません'; end if;
  if (select count(*) from public.lark_routes where name = '役員チームの日報' and kind = 'lark') <> 1 then raise exception '停止: 「役員チームの日報」(Lark) の行が 1 件ではありません'; end if;

  update public.lark_routes set webhook_url = 'hq.exec', is_active = true where name = '役員チームの日報（Slack）' and kind = 'slack';
  update public.lark_routes set is_active = false where name = '役員チームの日報' and kind = 'lark';
end $do$;

-- 確認（読むだけ・Lark の URL は出さない）:
--   select name, kind, is_active, case when kind = 'slack' then webhook_url else '(伏せ)' end as 宛先, role, events from public.lark_routes where name like '役員チームの日報%';

-- 【戻し】（Lark に戻す）:
-- update public.lark_routes set is_active = false where name = '役員チームの日報（Slack）' and kind = 'slack';
-- update public.lark_routes set is_active = true  where name = '役員チームの日報' and kind = 'lark';
