-- 入金メモのデータベース化の戻し方（表ごと消えるので、移行後は先にメモを控えること）
drop function if exists public.deposit_note_list();
drop function if exists public.deposit_note_set(text,date,text);
drop function if exists public.deposit_note_import(jsonb);
drop table if exists public.deposit_notes;
