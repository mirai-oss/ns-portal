-- 戻し用: 従来ポータル専用だった portal_layouts の旧エリア(kpi/main/side/wide) 24行を復元する
-- 担当F 2026-12-13（home の行には触れない）
insert into public.portal_layouts (role, area, widget_key, position, enabled, updated_at, size) values
  ('MASTER','kpi','kpi_sales',10,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','kpi','kpi_nippo',20,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','kpi','kpi_tasks',30,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','kpi','kpi_check',40,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','kpi','kpi_fl',50,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','kpi','kpi_mytasks',60,true,'2026-08-17 07:42:19.017+00','medium'),
  ('TEAM','kpi','kpi_sales',10,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','kpi','kpi_nippo',20,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','kpi','kpi_tasks',30,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','kpi','kpi_check',40,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','kpi','kpi_fl',50,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','kpi','kpi_mytasks',60,true,'2026-09-10 14:56:39.16+00','medium'),
  ('MASTER','main','panel_posts',20,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','main','panel_chart',10,true,'2026-08-17 07:42:19.017+00','medium'),
  ('TEAM','main','panel_chart',10,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','main','panel_posts',20,true,'2026-09-10 14:56:39.16+00','medium'),
  ('MASTER','side','panel_alerts',10,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','side','panel_mytasks',20,true,'2026-08-17 07:42:19.017+00','medium'),
  ('TEAM','side','panel_mytasks',20,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','side','panel_alerts',10,true,'2026-09-10 14:56:39.16+00','medium'),
  ('MASTER','wide','panel_timeline',20,true,'2026-08-17 07:42:19.017+00','medium'),
  ('MASTER','wide','panel_stores',10,true,'2026-08-17 07:42:19.017+00','medium'),
  ('TEAM','wide','panel_stores',10,true,'2026-09-10 14:56:39.16+00','medium'),
  ('TEAM','wide','panel_timeline',20,true,'2026-09-10 14:56:39.16+00','medium')
on conflict do nothing;
