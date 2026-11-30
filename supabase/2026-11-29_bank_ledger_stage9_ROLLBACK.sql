-- 段階9（2026-11-29_bank_ledger_stage9.sql）の取り消し。状態: **下書き（未適用）**。
-- 止まる条件（何も消さずに止まる）: 境界日数の設定を一度でも変えている（初期値の 1 件のほかに履歴がある・いまの値が 7 でない）。
--   止まらずに戻すと、省略した呼び出しの境界日数が黙って 7 に戻るため。先に bank_period_boundary_days_set で 7 に戻しても、履歴が残るので止まる（その場合は人が判断して、この確認を外す）。
-- 消えないもの: 期間・期間の履歴・紐付けの履歴（段階8の表）。bank_account_to_periods・bank_period_reclassify で作った記録はそのまま残る（段階8の関数で扱える）。
-- 戻すもの: bank_period_preview・bank_period_apply・bank_period_apply_all を段階8の定義（境界日数の既定 7）に戻す。段階9で足した関数・表・トリガー関数を消す。
do $$ begin
  if to_regclass('public.bank_ledger_settings_history') is not null then
    if exists (select 1 from public.bank_ledger_settings_history where not (before_value is null and after_value = 7 and actor_label = 'system:stage9'))
       or exists (select 1 from public.bank_ledger_settings where key = 'period_boundary_days' and value_int <> 7) then
      raise exception '段階9の取り消しを中止: 境界日数の設定が変更されています（変更の履歴があります）';
    end if;
  end if;
end $$;

drop function if exists public.bank_period_reclassify(uuid, uuid[], integer, text);
drop function if exists public.bank_period_impact(uuid);
drop function if exists public.bank_period_impact_core(uuid, integer);
drop function if exists public.bank_account_to_periods(uuid, uuid, date, text);

-- 段階8の定義に戻す（2026-11-28_bank_ledger_stage8_periods.sql の該当部分をそのまま写したもの）
create or replace function public.bank_period_preview(p_account uuid, p_boundary_days integer default 7)
returns table (transaction_id uuid, txn_date date, description text, deposit_amount bigint, withdrawal_amount bigint, counts_as_sales_deposit boolean,
               candidate_period_id uuid, candidate_store_id uuid, candidate_sales_corporation_id uuid, is_boundary boolean, boundary_kind text, applied_by_default boolean)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_corp uuid;
begin
  if not public.bank_ledger_admin() then raise exception '権限がありません'; end if;
  if coalesce(p_boundary_days, -1) < 0 then raise exception '境界の日数は 0 以上で指定してください'; end if;
  select a.corporation_id into v_corp from public.bank_accounts a where a.id = p_account;
  if not found then raise exception '口座が見つかりません'; end if;
  if not public.bank_corp_ok(v_corp) then raise exception '権限がありません（この口座の法人を見る権限がありません）'; end if;
  return query
    select c.transaction_id, c.txn_date, c.description, c.deposit_amount, c.withdrawal_amount, c.counts_as_sales_deposit,
           c.candidate_period_id, c.candidate_store_id, c.candidate_sales_corporation_id, c.is_boundary, c.boundary_kind,
           (c.candidate_period_id is not null and not c.is_boundary)
      from public.bank_period_candidates(p_account, p_boundary_days) c
     where (select public.bank_global_admin()) or c.corporation_id = any (coalesce((select public.bank_allowed_corp_ids()), '{}'::uuid[]));
end $$;
revoke all on function public.bank_period_preview(uuid, integer) from public, anon;
grant execute on function public.bank_period_preview(uuid, integer) to authenticated, service_role;

create or replace function public.bank_period_apply(p_account uuid, p_reason text, p_include_boundary boolean default false, p_boundary_days integer default 7)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_corp uuid;
begin
  if not (public.bank_ledger_admin() and public.bank_write_ok()) then raise exception '権限がありません（閲覧専用の権限では、紐付けはできません）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if coalesce(p_boundary_days, -1) < 0 then raise exception '境界の日数は 0 以上で指定してください'; end if;
  select a.corporation_id into v_corp from public.bank_accounts a where a.id = p_account;
  if not found then raise exception '口座が見つかりません'; end if;
  if not public.bank_corp_ok(v_corp) then raise exception '権限がありません（この口座の法人を見る権限がありません）'; end if;
  if not exists (select 1 from public.bank_account_store_periods where bank_account_id = p_account) then raise exception 'この口座には期間がありません'; end if;
  return public.bank_period_apply_core(p_account, p_reason, coalesce(p_include_boundary, false), p_boundary_days);
end $$;
revoke all on function public.bank_period_apply(uuid, text, boolean, integer) from public, anon;
grant execute on function public.bank_period_apply(uuid, text, boolean, integer) to authenticated, service_role;

create or replace function public.bank_period_apply_all(p_reason text, p_boundary_days integer default 7)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare a record; r jsonb; v_list jsonb := '[]'::jsonb; v_n int := 0; v_b int := 0; v_np int := 0; v_acc int := 0;
begin
  perform public.bank_assert_service();
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if coalesce(p_boundary_days, -1) < 0 then raise exception '境界の日数は 0 以上で指定してください'; end if;
  perform pg_advisory_xact_lock(hashtext('bank_period_apply_all'));
  for a in select distinct p.bank_account_id from public.bank_account_store_periods p order by 1 loop
    r := public.bank_period_apply_core(a.bank_account_id, p_reason, false, p_boundary_days);
    v_acc := v_acc + 1; v_n := v_n + (r ->> 'applied')::int; v_b := v_b + (r ->> 'skipped_boundary')::int; v_np := v_np + (r ->> 'skipped_no_period')::int;
    v_list := v_list || jsonb_build_array(r);
  end loop;
  return jsonb_build_object('ok', true, 'accounts', v_acc, 'applied', v_n, 'skipped_boundary', v_b, 'skipped_no_period', v_np, 'per_account', v_list);
end $$;
revoke all on function public.bank_period_apply_all(text, integer) from public, anon, authenticated;
grant execute on function public.bank_period_apply_all(text, integer) to service_role;

drop function if exists public.bank_period_boundary_days_set(integer, text);
drop function if exists public.bank_period_boundary_days();
drop table if exists public.bank_ledger_settings_history;
drop table if exists public.bank_ledger_settings;
drop function if exists public.bank_ledger_settings_hist_guard();
drop function if exists public.bank_ledger_settings_guard();
