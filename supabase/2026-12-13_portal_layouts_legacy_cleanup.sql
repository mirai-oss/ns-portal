-- 従来ポータル(index.html)削除に伴い、専用だった旧エリアの画面レイアウト設定を削除
-- 担当F 2026-12-13 / 統合ポータルは area='home' のみ使用（変更なし）
-- 戻し: 2026-12-13_portal_layouts_legacy_cleanup_ROLLBACK.sql
delete from public.portal_layouts where area in ('kpi','main','side','wide');
