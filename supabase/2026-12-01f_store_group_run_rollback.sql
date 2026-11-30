-- 2026-12-01f の戻し（group_run をすべて true にする）
begin;
create or replace view public.store_directory_v as
SELECT s.id,
    s.store_no,
    s.name,
    s.signs,
    c.name AS corporation_name,
    s.sort_order,
    s.is_active,
    s.weather_lat,
    s.weather_lon,
    s.seisan_target,
    s.file_key,
    COALESCE(( SELECT jsonb_agg(jsonb_build_object('alias', a.alias, 'kind', a.kind, 'source', a.source) ORDER BY a.alias) AS jsonb_agg
           FROM store_aliases a
          WHERE a.store_id = s.id), '[]'::jsonb) AS aliases,
    s.seisan_store_name,
    s.seisan_pl_categories_target,
    true AS group_run
   FROM stores s
     LEFT JOIN corporations c ON c.id = s.corporation_id;
notify pgrst, 'reload schema';
commit;
