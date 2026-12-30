-- 2026-12-30b_menu_push.sql を戻す（受け口と画面を前の版に戻してから）。待っている仕事は取り消す。関数の中の言葉は残っても害が無いので触らない
update public.crs_push_jobs set status = 'cancelled', finished_at = now(), error = '取り消しました' where kind = 'shop_menu' and status = 'queued';
drop function if exists public.shp_menu_push(uuid, jsonb, uuid);
