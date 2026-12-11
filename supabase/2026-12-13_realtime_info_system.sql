-- 画面のリアルタイム更新: 社内情報管理システム(ns-info-system)の画面を、合図(ns:info)で更新するための合図トリガー（info スキーマ）
-- 前提: 2026-12-12_realtime_foundation.sql 適用済み。合図は中身なし（画面が自分で取り直す）。テーブルが無ければ飛ばす。戻し方: ROLLBACK。
-- 付けない表: credential_secrets・credential_secret_history（パスワードの保管）、employee_salaries（給与）、audit_logs、contract_extractions。
--   中身の入らない合図でも、秘匿性の高い表の更新の「有無」を流さない方針。
do $$
declare
  v_tables constant text[] := array['bank_accounts','brands','categories','corporations','credential_change_requests','credential_new_requests','credential_stores','credentials','deadlines','documents','employee_change_requests','employees','loan_rate_history','loan_repayment_monthly','loan_store_allocations','loans','photos','properties','real_estate_properties','real_estate_units','stores','supplier_branch_stores','supplier_branches','suppliers','utilities','profiles','user_corporations','user_permissions','user_stores','role_corporations','role_permissions','roles'];
  t text;
begin
  foreach t in array v_tables loop
    if to_regclass('info.' || t) is not null then
      perform public.ns_rt_attach(('info.' || t)::regclass, 'ns:info');
    end if;
  end loop;
end $$;
