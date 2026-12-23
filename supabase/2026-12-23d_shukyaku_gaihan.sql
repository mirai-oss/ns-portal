-- 集客（2026-12-23）: 外販を分けて数える＋ダイニー台帳の受付名の意味（社長確認）
-- Ring-style・いちご屋＝外販／TL＝食べログ／GN＝ぐるなび／HP＝ホットペッパー／RT＝Retty。頭の 黒・うお・彩 は看板。
-- 2026-12-23c の後に流す。何度流しても同じ結果。shukyaku_* の表だけを変える。
begin;
alter table public.shukyaku_media drop constraint if exists shukyaku_media_kind_check;
alter table public.shukyaku_media add constraint shukyaku_media_kind_check check (kind in ('gourmet','map','sns','ad','agency','gaihan','other'));
alter table public.shukyaku_media_alias drop constraint if exists shukyaku_media_alias_channel_kind_check;
alter table public.shukyaku_media_alias add constraint shukyaku_media_alias_channel_kind_check check (channel_kind in ('net','tel','gaihan','walkin','other'));

insert into public.shukyaku_media (name, kind, connect, has_net_reservation, sort_order) values
  ('Ring-style','gaihan','none',false,180), ('いちご屋','gaihan','none',false,190)
on conflict (corporation_id, name) do nothing;

insert into public.shukyaku_media_alias (source, raw, media_id, brand_name_hint, channel_kind)
select 'rsv_dinii', v.raw, m.id, v.hint, v.kind
  from (
    select n as raw, n as media, '' as hint, 'gaihan' as kind from unnest(array['Ring-style','いちご屋']) n
    union all
    select b.pre || c.code, c.media, b.brand, 'net'
      from (values ('',''),('黒','黒霧屋'),('うお','うお蔵'),('彩','彩')) b(pre, brand)
     cross join (values ('TL','食べログ'),('GN','ぐるなび'),('HP','ホットペッパー'),('RT','Retty'),('Retty','Retty')) c(code, media)
  ) v
  join public.shukyaku_media m on m.corporation_id is null and m.name = v.media
on conflict (source, raw) do nothing;
commit;
