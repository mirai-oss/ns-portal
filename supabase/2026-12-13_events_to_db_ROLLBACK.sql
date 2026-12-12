drop function if exists public.event_list(); drop function if exists public.event_save(text,date,text,text,text,text); drop function if exists public.event_delete(text);
drop function if exists public.event_arena_save(text,jsonb,jsonb); drop function if exists public.event_seed_from_kd(); drop function if exists public._event_can_edit();
drop table if exists public.dash_events; drop table if exists public.event_venue_stores;
