-- 広告のDB化 段階1の取り消し（関数と3表を削除。画面・更新プログラムは段階1では変えていないので影響なし）
drop function if exists public.ad_fee_save(text,text,text,text,text,numeric,text);
drop function if exists public.ad_sales_save(text,text,text,jsonb);
drop function if exists public.ad_exclude_set(text,text,boolean);
drop function if exists public._ad_store(text);
drop table if exists public.ad_costs; drop table if exists public.ad_effects; drop table if exists public.ad_exclusions;
