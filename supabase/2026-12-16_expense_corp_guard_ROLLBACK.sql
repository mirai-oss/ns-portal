-- 経費の会社つき窓口を取り除く（画面を前の版に戻してから）。既存の expense_submit / expense_approve / expense_reject は変更していない
drop function if exists public.expense_submit_c(uuid, uuid);
drop function if exists public.expense_approve_c(uuid, uuid, text);
drop function if exists public.expense_reject_c(uuid, uuid, text);
drop function if exists public.expense_corp_guard(uuid, uuid, boolean);
