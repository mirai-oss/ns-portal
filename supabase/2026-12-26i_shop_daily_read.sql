-- 2026-12-26 店舗情報: 媒体に今出ている内容を、毎日 10:50（日本時間）に読む。直す仕事は、人が保存したときだけ
select cron.schedule('shp-daily-read', '50 1 * * *', 'select public.shp_request_read(null, null)');
