-- shp_push は、その前の形（2026-12-26 の店舗情報の自動反映の SQL）に戻す
drop trigger if exists shp_plan_drop on public.crs_push_jobs;
drop function if exists public.shp_plan_drop();
