-- 画面のリアルタイム更新 段6: エクスポート画面（出力履歴・媒体名の対応）と、ポータルの「入金・売掛」件数バッジ（ar_receivables）
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。合図は中身なし。テーブルが無ければ飛ばす。戻し方: ROLLBACK。
--   export_history / tpl_media_alias → ns:export、ar_receivables → ns:invoices（ポータルのバッジは既に ns:invoices で再計算する）
do $$
declare
  v_names constant text[][] := array[
    ['export_history','ns:export'],['tpl_media_alias','ns:export'],['ar_receivables','ns:invoices']];
  i int;
begin
  for i in 1 .. array_length(v_names, 1) loop
    if to_regclass('public.' || v_names[i][1]) is not null then
      perform public.ns_rt_attach(('public.' || v_names[i][1])::regclass, v_names[i][2]);
    end if;
  end loop;
end $$;
