-- 24番 D① 第3段階 3a（振込・証拠・照合 22本）: 法人の確認と記録  2026-12-16 担当D  ※下書き・未適用（司令塔の確認 → 社長の OK の後に適用）
-- 方式は第2段階と同じ: 元の関数を __impl に改名（画面・匿名から呼べない）→ 同じ名前・引数・戻り値の「入口」が
--   法人の確認（payroll_corp_gate）→ 元の処理 → 成功したら記録（payroll_corp_log・操作/法人/年月のみ）。元の中身は無変更。
-- 確認の関数は第2段階の payroll_corp_gate を使う（新しい確認の仕組みは作らない・gate は変更しない）。
-- ・サーバーの自動処理（サービス鍵・操作者なし）は従来どおり通る（銀行取得ジョブ・照合のサーバー関数など）。
-- ・バッチ／行／証憑から法人を出す小さな補助関数だけ足す（確認はしない）。
-- ・hq_check_payroll_task_item は、p_kind='transfer'（振込）で法人IDがあるときだけ確認する。'cash'（現金手渡し）は 3b までは確認しない
--   （本番の cash_handoff_complete が、契約の法人IDつきで内部から呼ぶ。止めると、法人を扱えない店長・チームの完了で本部タスクのチェックだけ付かなくなる）。
-- ・証憑の追加・不在の記録は、バッチを指定したときバッチの法人と引数の法人が同じことも確認（法人を偽って別法人のバッチに付けるのを防ぐ）。
--   手動確認は、証憑を指定したとき証憑の法人とバッチの法人が同じことを確認。
begin;

create or replace function public.payroll_batch_corp(p_batch uuid) returns uuid language sql stable security definer set search_path = public as $$
  select b.corporation_id from public.payroll_transfer_batches b where b.id = p_batch $$;
create or replace function public.payroll_line_corp(p_line uuid) returns uuid language sql stable security definer set search_path = public as $$
  select b.corporation_id from public.payroll_transfer_batch_lines l join public.payroll_transfer_batches b on b.id = l.batch_id where l.id = p_line $$;
create or replace function public.payroll_evidence_corp(p_ev uuid) returns uuid language sql stable security definer set search_path = public as $$
  select e.corporation_id from public.payroll_transfer_evidence e where e.id = p_ev $$;
revoke all on function public.payroll_batch_corp(uuid), public.payroll_line_corp(uuid), public.payroll_evidence_corp(uuid) from public, anon, authenticated;
grant execute on function public.payroll_batch_corp(uuid), public.payroll_line_corp(uuid), public.payroll_evidence_corp(uuid) to service_role;

-- 1) 元の関数を改名して画面から隠す
alter function public.hq_check_payroll_task_item(text, text, text, uuid) rename to hq_check_payroll_task_item__impl;
revoke all on function public.hq_check_payroll_task_item__impl(text, text, text, uuid) from public, anon, authenticated;
alter function public.hr_payroll_transfer_prepare(text, uuid) rename to hr_payroll_transfer_prepare__impl;
revoke all on function public.hr_payroll_transfer_prepare__impl(text, uuid) from public, anon, authenticated;
alter function public.payroll_transfer_bank_csv_register(jsonb, jsonb, text, text) rename to payroll_transfer_bank_csv_register__impl;
revoke all on function public.payroll_transfer_bank_csv_register__impl(jsonb, jsonb, text, text) from public, anon, authenticated;
alter function public.payroll_transfer_batch_complete(uuid, text) rename to payroll_transfer_batch_complete__impl;
revoke all on function public.payroll_transfer_batch_complete__impl(uuid, text) from public, anon, authenticated;
alter function public.payroll_transfer_batch_discard(uuid, text) rename to payroll_transfer_batch_discard__impl;
revoke all on function public.payroll_transfer_batch_discard__impl(uuid, text) from public, anon, authenticated;
alter function public.payroll_transfer_batch_freeze(text, uuid, date, boolean) rename to payroll_transfer_batch_freeze__impl;
revoke all on function public.payroll_transfer_batch_freeze__impl(text, uuid, date, boolean) from public, anon, authenticated;
alter function public.payroll_transfer_batch_freeze_custom(text, uuid, text, date, jsonb, text, text) rename to payroll_transfer_batch_freeze_custom__impl;
revoke all on function public.payroll_transfer_batch_freeze_custom__impl(text, uuid, text, date, jsonb, text, text) from public, anon, authenticated;
alter function public.payroll_transfer_evidence_add(text, uuid, text, text, text, text, bigint, text, timestamp with time zone, text, text, uuid, uuid, text) rename to payroll_transfer_evidence_add__impl;
revoke all on function public.payroll_transfer_evidence_add__impl(text, uuid, text, text, text, text, bigint, text, timestamp with time zone, text, text, uuid, uuid, text) from public, anon, authenticated;
alter function public.payroll_transfer_evidence_correct(uuid, text, text) rename to payroll_transfer_evidence_correct__impl;
revoke all on function public.payroll_transfer_evidence_correct__impl(uuid, text, text) from public, anon, authenticated;
alter function public.payroll_transfer_evidence_corrections_list(text, uuid) rename to payroll_transfer_evidence_corrections_list__impl;
revoke all on function public.payroll_transfer_evidence_corrections_list__impl(text, uuid) from public, anon, authenticated;
alter function public.payroll_transfer_evidence_unavailable(text, uuid, text, text, text, text, uuid, uuid, text) rename to payroll_transfer_evidence_unavailable__impl;
revoke all on function public.payroll_transfer_evidence_unavailable__impl(text, uuid, text, text, text, text, uuid, uuid, text) from public, anon, authenticated;
alter function public.payroll_transfer_line_recon_view(uuid) rename to payroll_transfer_line_recon_view__impl;
revoke all on function public.payroll_transfer_line_recon_view__impl(uuid) from public, anon, authenticated;
alter function public.payroll_transfer_manual_confirm(uuid, uuid, text, text, uuid) rename to payroll_transfer_manual_confirm__impl;
revoke all on function public.payroll_transfer_manual_confirm__impl(uuid, uuid, text, text, uuid) from public, anon, authenticated;
alter function public.payroll_transfer_manual_confirm_matched(uuid, text, text, uuid) rename to payroll_transfer_manual_confirm_matched__impl;
revoke all on function public.payroll_transfer_manual_confirm_matched__impl(uuid, text, text, uuid) from public, anon, authenticated;
alter function public.payroll_transfer_manual_revoke(uuid, uuid, text) rename to payroll_transfer_manual_revoke__impl;
revoke all on function public.payroll_transfer_manual_revoke__impl(uuid, uuid, text) from public, anon, authenticated;
alter function public.payroll_transfer_mf_total_record(uuid, text, text, integer, date, text, numeric, text, boolean) rename to payroll_transfer_mf_total_record__impl;
revoke all on function public.payroll_transfer_mf_total_record__impl(uuid, text, text, integer, date, text, numeric, text, boolean) from public, anon, authenticated;
alter function public.payroll_transfer_paid_backfill(uuid) rename to payroll_transfer_paid_backfill__impl;
revoke all on function public.payroll_transfer_paid_backfill__impl(uuid) from public, anon, authenticated;
alter function public.payroll_transfer_paid_unmark(uuid, text) rename to payroll_transfer_paid_unmark__impl;
revoke all on function public.payroll_transfer_paid_unmark__impl(uuid, text) from public, anon, authenticated;
alter function public.payroll_transfer_recon_run(uuid) rename to payroll_transfer_recon_run__impl;
revoke all on function public.payroll_transfer_recon_run__impl(uuid) from public, anon, authenticated;
alter function public.payroll_transfer_recon_slack_summary(uuid) rename to payroll_transfer_recon_slack_summary__impl;
revoke all on function public.payroll_transfer_recon_slack_summary__impl(uuid) from public, anon, authenticated;
alter function public.payroll_transfer_recon_status(text, uuid) rename to payroll_transfer_recon_status__impl;
revoke all on function public.payroll_transfer_recon_status__impl(text, uuid) from public, anon, authenticated;
alter function public.payroll_transfer_task_check(uuid) rename to payroll_transfer_task_check__impl;
revoke all on function public.payroll_transfer_task_check__impl(uuid) from public, anon, authenticated;

-- 2) 入口
create or replace function public.hq_check_payroll_task_item(p_year_month text, p_kind text, p_person_name text, p_corp_id uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid;
begin
  v_corp := p_corp_id;
  if v_corp is not null and p_kind = 'transfer' then v_uid := public.payroll_corp_gate(v_corp); end if;   -- 'cash'（現金手渡し）は、3b までは今までどおり確認しない（cash_handoff_complete が契約の法人IDつきで内部から呼ぶため。止めると店長・チームの完了で本部タスクのチェックだけ付かなくなる）
  return public.hq_check_payroll_task_item__impl(p_year_month, p_kind, p_person_name, p_corp_id);
end $$;

create or replace function public.hr_payroll_transfer_prepare(p_year_month text, p_corp uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid;
begin
  v_corp := p_corp;
  v_uid := public.payroll_corp_gate(v_corp);
  return public.hr_payroll_transfer_prepare__impl(p_year_month, p_corp);
end $$;

create or replace function public.payroll_transfer_bank_csv_register(p_transfer jsonb, p_details jsonb, p_csv_sha256 text, p_csv_format text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := nullif(p_transfer ->> 'corporation_id','')::uuid;
  v_uid := public.payroll_corp_gate(v_corp);
  r := public.payroll_transfer_bank_csv_register__impl(p_transfer, p_details, p_csv_sha256, p_csv_format);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_bank_csv_register', (select b.year_month from public.payroll_transfer_batches b where b.id = null)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_batch_complete(p_batch_id uuid, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_batch_complete__impl(p_batch_id, p_note);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_batch_complete', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_batch_discard(p_batch_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_batch_discard__impl(p_batch_id, p_reason);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_batch_discard', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_batch_freeze(p_year_month text, p_corp_id uuid, p_scheduled_date date default null, p_skip_unready boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := p_corp_id;
  v_uid := public.payroll_corp_gate(v_corp);
  r := public.payroll_transfer_batch_freeze__impl(p_year_month, p_corp_id, p_scheduled_date, p_skip_unready);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_batch_freeze', p_year_month); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_batch_freeze_custom(p_year_month text, p_corp_id uuid, p_kind text, p_scheduled_date date, p_lines jsonb, p_reason text, p_account_source text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := p_corp_id;
  v_uid := public.payroll_corp_gate(v_corp);
  r := public.payroll_transfer_batch_freeze_custom__impl(p_year_month, p_corp_id, p_kind, p_scheduled_date, p_lines, p_reason, p_account_source);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_batch_freeze_custom', p_year_month); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_evidence_add(p_year_month text, p_corp_id uuid, p_kind text, p_storage_bucket text, p_storage_path text, p_sha256 text, p_size_bytes bigint, p_mime text, p_fetched_at timestamp with time zone, p_source text, p_fetched_by text default null, p_batch_id uuid default null, p_bank_transfer_id uuid default null, p_bank_status text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := p_corp_id;
  v_uid := public.payroll_corp_gate(v_corp);
  if p_batch_id is not null and public.payroll_batch_corp(p_batch_id) is distinct from v_corp then raise exception 'バッチの法人と、指定した法人が違います'; end if;
  r := public.payroll_transfer_evidence_add__impl(p_year_month, p_corp_id, p_kind, p_storage_bucket, p_storage_path, p_sha256, p_size_bytes, p_mime, p_fetched_at, p_source, p_fetched_by, p_batch_id, p_bank_transfer_id, p_bank_status);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_evidence_add', p_year_month); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_evidence_correct(p_evidence_id uuid, p_action text, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_evidence_corp(p_evidence_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;
  r := public.payroll_transfer_evidence_correct__impl(p_evidence_id, p_action, p_reason);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_evidence_correct', (select e.year_month from public.payroll_transfer_evidence e where e.id = p_evidence_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_evidence_corrections_list(p_year_month text, p_corp_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid;
begin
  v_corp := p_corp_id;
  v_uid := public.payroll_corp_gate(v_corp);
  return public.payroll_transfer_evidence_corrections_list__impl(p_year_month, p_corp_id);
end $$;

create or replace function public.payroll_transfer_evidence_unavailable(p_year_month text, p_corp_id uuid, p_wanted_kind text, p_reason text, p_source text, p_fetched_by text default null, p_batch_id uuid default null, p_bank_transfer_id uuid default null, p_bank_status text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := p_corp_id;
  v_uid := public.payroll_corp_gate(v_corp);
  if p_batch_id is not null and public.payroll_batch_corp(p_batch_id) is distinct from v_corp then raise exception 'バッチの法人と、指定した法人が違います'; end if;
  r := public.payroll_transfer_evidence_unavailable__impl(p_year_month, p_corp_id, p_wanted_kind, p_reason, p_source, p_fetched_by, p_batch_id, p_bank_transfer_id, p_bank_status);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_evidence_unavailable', p_year_month); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_line_recon_view(p_batch_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  return public.payroll_transfer_line_recon_view__impl(p_batch_id);
end $$;

create or replace function public.payroll_transfer_manual_confirm(p_batch_id uuid, p_user_id uuid, p_basis text, p_reason text, p_evidence_id uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  if p_evidence_id is not null and public.payroll_evidence_corp(p_evidence_id) is distinct from v_corp then raise exception '証憑の法人と、バッチの法人が違います'; end if;
  r := public.payroll_transfer_manual_confirm__impl(p_batch_id, p_user_id, p_basis, p_reason, p_evidence_id);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_manual_confirm', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_manual_confirm_matched(p_batch_id uuid, p_basis text, p_reason text, p_evidence_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  if p_evidence_id is not null and public.payroll_evidence_corp(p_evidence_id) is distinct from v_corp then raise exception '証憑の法人と、バッチの法人が違います'; end if;
  r := public.payroll_transfer_manual_confirm_matched__impl(p_batch_id, p_basis, p_reason, p_evidence_id);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_manual_confirm_matched', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_manual_revoke(p_batch_id uuid, p_user_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_manual_revoke__impl(p_batch_id, p_user_id, p_reason);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_manual_revoke', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_mf_total_record(p_batch_id uuid, p_tenant_id text, p_journal_id text, p_branch_no integer, p_transaction_date date, p_deposit_account text, p_amount numeric, p_remark text default null, p_conclusive boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_mf_total_record__impl(p_batch_id, p_tenant_id, p_journal_id, p_branch_no, p_transaction_date, p_deposit_account, p_amount, p_remark, p_conclusive);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_mf_total_record', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_paid_backfill(p_batch_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_paid_backfill__impl(p_batch_id);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_paid_backfill', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_paid_unmark(p_line_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_line_corp(p_line_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;
  r := public.payroll_transfer_paid_unmark__impl(p_line_id, p_reason);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_paid_unmark', (select b.year_month from public.payroll_transfer_batch_lines l join public.payroll_transfer_batches b on b.id=l.batch_id where l.id = p_line_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_recon_run(p_batch_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_recon_run__impl(p_batch_id);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_recon_run', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

create or replace function public.payroll_transfer_recon_slack_summary(p_batch_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  return public.payroll_transfer_recon_slack_summary__impl(p_batch_id);
end $$;

create or replace function public.payroll_transfer_recon_status(p_year_month text, p_corp_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid;
begin
  v_corp := p_corp_id;
  v_uid := public.payroll_corp_gate(v_corp);
  return public.payroll_transfer_recon_status__impl(p_year_month, p_corp_id);
end $$;

create or replace function public.payroll_transfer_task_check(p_batch_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_uid uuid; r jsonb;
begin
  v_corp := public.payroll_batch_corp(p_batch_id);
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp); end if;   -- バッチが無いときは、元の関数が「見つかりません」を返す
  r := public.payroll_transfer_task_check__impl(p_batch_id);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.transfer_task_check', (select b.year_month from public.payroll_transfer_batches b where b.id = p_batch_id)); end if;
  return r;
end $$;

-- 3) 権限（元と同じ: ログイン済みとサーバーだけ）
revoke all on function public.hq_check_payroll_task_item(text, text, text, uuid) from public, anon;
grant execute on function public.hq_check_payroll_task_item(text, text, text, uuid) to authenticated, service_role;
revoke all on function public.hr_payroll_transfer_prepare(text, uuid) from public, anon;
grant execute on function public.hr_payroll_transfer_prepare(text, uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_bank_csv_register(jsonb, jsonb, text, text) from public, anon;
grant execute on function public.payroll_transfer_bank_csv_register(jsonb, jsonb, text, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_batch_complete(uuid, text) from public, anon;
grant execute on function public.payroll_transfer_batch_complete(uuid, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_batch_discard(uuid, text) from public, anon;
grant execute on function public.payroll_transfer_batch_discard(uuid, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_batch_freeze(text, uuid, date, boolean) from public, anon;
grant execute on function public.payroll_transfer_batch_freeze(text, uuid, date, boolean) to authenticated, service_role;
revoke all on function public.payroll_transfer_batch_freeze_custom(text, uuid, text, date, jsonb, text, text) from public, anon;
grant execute on function public.payroll_transfer_batch_freeze_custom(text, uuid, text, date, jsonb, text, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_evidence_add(text, uuid, text, text, text, text, bigint, text, timestamp with time zone, text, text, uuid, uuid, text) from public, anon;
grant execute on function public.payroll_transfer_evidence_add(text, uuid, text, text, text, text, bigint, text, timestamp with time zone, text, text, uuid, uuid, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_evidence_correct(uuid, text, text) from public, anon;
grant execute on function public.payroll_transfer_evidence_correct(uuid, text, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_evidence_corrections_list(text, uuid) from public, anon;
grant execute on function public.payroll_transfer_evidence_corrections_list(text, uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_evidence_unavailable(text, uuid, text, text, text, text, uuid, uuid, text) from public, anon;
grant execute on function public.payroll_transfer_evidence_unavailable(text, uuid, text, text, text, text, uuid, uuid, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_line_recon_view(uuid) from public, anon;
grant execute on function public.payroll_transfer_line_recon_view(uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_manual_confirm(uuid, uuid, text, text, uuid) from public, anon;
grant execute on function public.payroll_transfer_manual_confirm(uuid, uuid, text, text, uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_manual_confirm_matched(uuid, text, text, uuid) from public, anon;
grant execute on function public.payroll_transfer_manual_confirm_matched(uuid, text, text, uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_manual_revoke(uuid, uuid, text) from public, anon;
grant execute on function public.payroll_transfer_manual_revoke(uuid, uuid, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_mf_total_record(uuid, text, text, integer, date, text, numeric, text, boolean) from public, anon;
grant execute on function public.payroll_transfer_mf_total_record(uuid, text, text, integer, date, text, numeric, text, boolean) to authenticated, service_role;
revoke all on function public.payroll_transfer_paid_backfill(uuid) from public, anon;
grant execute on function public.payroll_transfer_paid_backfill(uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_paid_unmark(uuid, text) from public, anon;
grant execute on function public.payroll_transfer_paid_unmark(uuid, text) to authenticated, service_role;
revoke all on function public.payroll_transfer_recon_run(uuid) from public, anon;
grant execute on function public.payroll_transfer_recon_run(uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_recon_slack_summary(uuid) from public, anon;
grant execute on function public.payroll_transfer_recon_slack_summary(uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_recon_status(text, uuid) from public, anon;
grant execute on function public.payroll_transfer_recon_status(text, uuid) to authenticated, service_role;
revoke all on function public.payroll_transfer_task_check(uuid) from public, anon;
grant execute on function public.payroll_transfer_task_check(uuid) to authenticated, service_role;

-- 4) 注意書き
comment on function public.hq_check_payroll_task_item(text, text, text, uuid) is '入口（24番 3a・2026-12-16）。本体は hq_check_payroll_task_item__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.hr_payroll_transfer_prepare(text, uuid) is '入口（24番 3a・2026-12-16）。本体は hr_payroll_transfer_prepare__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_bank_csv_register(jsonb, jsonb, text, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_bank_csv_register__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_batch_complete(uuid, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_batch_complete__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_batch_discard(uuid, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_batch_discard__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_batch_freeze(text, uuid, date, boolean) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_batch_freeze__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_batch_freeze_custom(text, uuid, text, date, jsonb, text, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_batch_freeze_custom__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_evidence_add(text, uuid, text, text, text, text, bigint, text, timestamp with time zone, text, text, uuid, uuid, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_evidence_add__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_evidence_correct(uuid, text, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_evidence_correct__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_evidence_corrections_list(text, uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_evidence_corrections_list__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_evidence_unavailable(text, uuid, text, text, text, text, uuid, uuid, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_evidence_unavailable__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_line_recon_view(uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_line_recon_view__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_manual_confirm(uuid, uuid, text, text, uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_manual_confirm__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_manual_confirm_matched(uuid, text, text, uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_manual_confirm_matched__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_manual_revoke(uuid, uuid, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_manual_revoke__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_mf_total_record(uuid, text, text, integer, date, text, numeric, text, boolean) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_mf_total_record__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_paid_backfill(uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_paid_backfill__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_paid_unmark(uuid, text) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_paid_unmark__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_recon_run(uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_recon_run__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_recon_slack_summary(uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_recon_slack_summary__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_recon_status(text, uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_recon_status__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';
comment on function public.payroll_transfer_task_check(uuid) is '入口（24番 3a・2026-12-16）。本体は payroll_transfer_task_check__impl。古い SQL で create or replace すると、法人の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_3a_ROLLBACK.sql。';

commit;
