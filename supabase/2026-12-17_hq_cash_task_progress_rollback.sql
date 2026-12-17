-- 2026-12-17 担当E: 上の関数を消すだけ（表・データには触れていない。画面側は読めないとき「確認できません」と出すだけで壊れない）
drop function if exists public.hq_cash_task_progress(uuid);
