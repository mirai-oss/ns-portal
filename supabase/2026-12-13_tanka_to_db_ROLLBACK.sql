drop function if exists public.tanka_list(); drop function if exists public.tanka_save(text,text,numeric,numeric,numeric,text,text,text);
drop function if exists public.tanka_delete(text,text); drop function if exists public.tanka_import(jsonb); drop function if exists public._tanka_can_edit(text);
drop table if exists public.ad_unit_prices;
