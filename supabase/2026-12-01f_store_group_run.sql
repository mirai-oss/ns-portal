-- 店舗一覧に「直営店・グループ運営の店舗か」の列を足す  2026-12-01（担当F・社長依頼）
--   group_run = 今日の運営の登録が「直営」か、運営者がグループの法人（他社への業務委託は false。登録が無い店舗も false）
--   仕入れ移動と経費の申請で選べる店舗に使う。列を末尾に足すだけで、今ある列・権限は変えない。
--   戻し方: 2026-12-01f_store_group_run_rollback.sql（列は残し、すべて true にする＝今までどおり全店が選べる）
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
    (EXISTS ( SELECT 1
           FROM store_operation_relations r
          WHERE r.store_id = s.id AND r.effective_from <= (now() AT TIME ZONE 'Asia/Tokyo')::date
            AND (r.effective_to IS NULL OR r.effective_to >= (now() AT TIME ZONE 'Asia/Tokyo')::date)
            AND (r.relation_type = 'direct' OR r.operator_entity_type = 'corporation'))) AS group_run
   FROM stores s
     LEFT JOIN corporations c ON c.id = s.corporation_id;
notify pgrst, 'reload schema';
commit;
