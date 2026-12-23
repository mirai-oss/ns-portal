-- 戻し: 2026-12-23d_shukyaku_gaihan.sql（足した受付名と外販を消し、「未分類」に戻す）
begin;
delete from public.shukyaku_media_alias where channel_kind = 'gaihan'
   or (source = 'rsv_dinii' and raw ~ '^(黒|うお|彩)?(TL|GN|HP|RT|Retty)$' and raw not in ('黒HP','黒GN','うおHP','うおGN','うおRetty'));
delete from public.shukyaku_media where kind = 'gaihan';
alter table public.shukyaku_media drop constraint if exists shukyaku_media_kind_check;
alter table public.shukyaku_media add constraint shukyaku_media_kind_check check (kind in ('gourmet','map','sns','ad','agency','other'));
alter table public.shukyaku_media_alias drop constraint if exists shukyaku_media_alias_channel_kind_check;
alter table public.shukyaku_media_alias add constraint shukyaku_media_alias_channel_kind_check check (channel_kind in ('net','tel','walkin','other'));
commit;
