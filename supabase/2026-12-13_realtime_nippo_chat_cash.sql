-- 画面のリアルタイム更新: 日報(nippo)のチャットと現金手渡しサインを、合図で更新するための合図トリガー（2本）
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。合図は中身なし（画面が今までと同じ取得で取り直す）。戻し方: ROLLBACK。
--   public.messages → ns:chat ／ public.sf_cash_handoff_signatures → ns:cash
do $$
declare
  v_names constant text[][] := array[['messages','ns:chat'],['sf_cash_handoff_signatures','ns:cash']];
  i int;
begin
  for i in 1 .. array_length(v_names, 1) loop
    if to_regclass('public.' || v_names[i][1]) is not null then
      perform public.ns_rt_attach(('public.' || v_names[i][1])::regclass, v_names[i][2]);
    end if;
  end loop;
end $$;
