-- 【下書き・本番未適用】法人ごとの本社の店3つを元に戻す（削除）。
--   注意: 新しい本社の店に、損益・請求書・本部タスクなどの記録が付いたあとは、削除すると記録が宙に浮くので、止めて知らせる（その場合は店を残して非稼働のままにする）。
begin;
do $g$
declare v_ids text[]; r record; v_c int; v_bad text := '';
begin
  select array_agg(id::text) into v_ids from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active;
  if coalesce(array_length(v_ids, 1), 0) = 0 then raise exception '戻す対象の店が見つかりません（すでに戻っている可能性）'; end if;
  for r in select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
            where c.table_schema = 'public' and c.column_name = 'store_id' and c.table_name not in ('chat_rooms', 'store_corporation_periods') loop
    execute format('select count(*) from public.%I where store_id::text = any($1)', r.table_name) into v_c using v_ids;
    if v_c > 0 then v_bad := v_bad || r.table_name || '=' || v_c || ' '; end if;
  end loop;
  if v_bad <> '' then raise exception '新しい本社の店に記録が付いているので削除しません（店は残し、非稼働のままにしてください）: %', v_bad; end if;
end $g$;
delete from public.chat_rooms where type = 'store' and store_id in (select id from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active);
delete from public.store_corporation_periods where store_id in (select id from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active);
delete from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active;
do $g$ begin
  if (select count(*) from public.stores) <> 16 then raise exception '戻しの結果が違います: 店舗マスタの行数が16に戻っていません'; end if;
end $g$;
commit;
