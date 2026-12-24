-- 2026-12-24n_login_board.sql の戻し。先に course-api と画面を前の版に戻してから流す。社内情報管理に入れた登録は残る。「使っていない」の印は消える。
begin;
drop function if exists public.crs_info_put(uuid, uuid, text, text, text, text, uuid);
drop function if exists public.crs_info_tie(uuid, uuid, text, uuid);
drop function if exists public.crs_info_name(text, text);
drop table if exists public.crs_media_unused;
delete from public.tenant_scope_registry where table_name = 'crs_media_unused';
create or replace function public.crs_info_media(p_service text, p_url text) returns text
language sql immutable set search_path = public, pg_temp
as $$
  select case
    when coalesce(p_url,'') ~* 'tabelog\.com' or p_service like '%食べログ%' then 'tabelog'
    when coalesce(p_url,'') ~* 'gnavi\.co\.jp' or p_service like '%ぐるなび%' then 'gnavi'
    when coalesce(p_url,'') ~* 'hotpepper\.jp' or p_service like '%ホットペッパー%' then 'hotpepper' end
$$;
commit;
