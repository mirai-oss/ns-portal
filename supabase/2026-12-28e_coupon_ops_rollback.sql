-- 2026-12-28e を戻す。待っている shop_coupon の仕事は、先に取り消す
begin;
update public.crs_push_jobs set status = 'cancelled', finished_at = now(), error = '取り消しました' where kind = 'shop_coupon' and status = 'queued';
drop trigger if exists shp_coupon_opdone on public.crs_push_jobs;
drop function if exists public.shp_coupon_opdone(), public.shp_coupon_op(uuid, jsonb, jsonb, uuid), public.shp_coupon_forget(uuid, uuid, uuid), public.shp_coupon_sort(uuid, uuid[]);
do $$ declare f text; d text; begin
  foreach f in array array['crs_push_claim','crs_push_finish','shp_request_read'] loop
    select pg_get_functiondef(p.oid) into strict d from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f;
    execute replace(d, ',''shop_coupon''', '');
  end loop;
end $$;
commit;
-- 仕事の種類（shop_coupon）は、済んだ仕事の記録があるので残す。shp_coupon_save は、2026-12-28b を流し直すと元に戻る
