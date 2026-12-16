-- 24番 D①第2段階（2026-12-16・担当D）: 給与の確定まわりのDB関数に「その人がその法人を扱えるか」の確認と、処理の記録を付ける。
-- 方式: 元の関数を __impl に改名（画面からは呼べない）し、同じ名前・同じ引数の入口を作る。入口が 法人の確認 → 元の処理 → 成功したら記録 の順に動く。
--   元の関数の中身は1文字も変えない。戻すときは改名を戻して入口を消すだけ（ROLLBACK.sql）。
-- ・確認は先頭、記録は成功して返す直前（ok:false で終わった処理は記録しない）。確認用（STABLE）の関数は確認だけで、書き込まない。
-- ・「ログインなしを通す」のは、サーバーの役割（onboarding_is_service()）で、操作者の指定が無い自動処理のときだけ。サーバーが操作者（p_actor）を渡したときは、その人で確認する。
-- ・記録（corp_activity_log）には、操作・法人・対象の年月だけ。氏名・口座・金額・理由の文は入れない。
begin;

-- 1) 操作する人が、その法人を扱えるか（user_corporations・有効期間内）。操作者を返す（自動処理は null）
create or replace function public.payroll_corp_gate(p_corp uuid, p_actor uuid default null)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then
    if not public.onboarding_is_service() then raise exception '認証が必要です'; end if;
    if p_actor is null then return null; end if;           -- サーバーの自動処理（操作者の指定なし）は今までどおり
    v_uid := p_actor;                                      -- サーバーが操作者を渡した（Slack など）: その人で確認
  end if;
  if p_corp is null then raise exception '法人を指定してください'; end if;
  if not exists (select 1 from public.user_corporations uc
                  where uc.user_id = v_uid and uc.corporation_id = p_corp and uc.valid_from <= current_date
                    and (uc.valid_to is null or uc.valid_to >= current_date)) then
    raise exception 'この法人の給与は扱えません';
  end if;
  return v_uid;
end $$;
revoke all on function public.payroll_corp_gate(uuid, uuid) from public, anon;
grant execute on function public.payroll_corp_gate(uuid, uuid) to authenticated, service_role;

-- 2) 記録（成功した処理だけ・個人名や金額は入れない）
create or replace function public.payroll_corp_log(p_user uuid, p_corp uuid, p_action text, p_ym text, p_detail jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_corp is null then return; end if;
  insert into public.corp_activity_log(user_id, action, corporation_id, target, target_id, detail)
  values (p_user, p_action, p_corp, 'payroll_month', p_ym, coalesce(p_detail, '{}'::jsonb));
end $$;
revoke all on function public.payroll_corp_log(uuid, uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.payroll_corp_log(uuid, uuid, text, text, jsonb) to service_role;

-- 3) 元の関数を改名して画面から隠す
alter function public.hq_create_payroll_tasks(text, text, uuid) rename to hq_create_payroll_tasks__impl;
revoke all on function public.hq_create_payroll_tasks__impl(text, text, uuid) from public, anon, authenticated;
alter function public.hq_cancel_payroll_preview(text, uuid) rename to hq_cancel_payroll_preview__impl;
revoke all on function public.hq_cancel_payroll_preview__impl(text, uuid) from public, anon, authenticated;
alter function public.hq_cancel_payroll_tasks(text, uuid, text, boolean) rename to hq_cancel_payroll_tasks__impl;
revoke all on function public.hq_cancel_payroll_tasks__impl(text, uuid, text, boolean) from public, anon, authenticated;
alter function public.payroll_finalized_status(text, uuid) rename to payroll_finalized_status__impl;
revoke all on function public.payroll_finalized_status__impl(text, uuid) from public, anon, authenticated;
alter function public.hr_payroll_wage_guard_status(text, uuid) rename to hr_payroll_wage_guard_status__impl;
revoke all on function public.hr_payroll_wage_guard_status__impl(text, uuid) from public, anon, authenticated;
alter function public.hr_payroll_wage_hold_release_request(text, uuid, uuid, text, uuid) rename to hr_payroll_wage_hold_release_request__impl;
revoke all on function public.hr_payroll_wage_hold_release_request__impl(text, uuid, uuid, text, uuid) from public, anon, authenticated;
alter function public.hr_payroll_wage_hold_release_decide(uuid, text, text, uuid) rename to hr_payroll_wage_hold_release_decide__impl;
revoke all on function public.hr_payroll_wage_hold_release_decide__impl(uuid, text, text, uuid) from public, anon, authenticated;
alter function public.hr_payroll_wage_hold_release_cancel(uuid, text, uuid) rename to hr_payroll_wage_hold_release_cancel__impl;
revoke all on function public.hr_payroll_wage_hold_release_cancel__impl(uuid, text, uuid) from public, anon, authenticated;

-- 4) 入口（同じ名前・同じ引数・同じ戻り値）
create or replace function public.hq_create_payroll_tasks(p_year_month text, p_corp text default null, p_corp_id uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid := coalesce(p_corp_id, (select c.id from public.corporations c where c.name = p_corp limit 1)); v_uid uuid; r jsonb;
begin
  v_uid := public.payroll_corp_gate(v_corp);
  r := public.hq_create_payroll_tasks__impl(p_year_month, p_corp, p_corp_id);
  perform public.payroll_corp_log(v_uid, v_corp, 'payroll.finalize', p_year_month);
  return r;
end $$;

create or replace function public.hq_cancel_payroll_preview(p_year_month text, p_corp_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.payroll_corp_gate(p_corp_id);
  return public.hq_cancel_payroll_preview__impl(p_year_month, p_corp_id);
end $$;

create or replace function public.hq_cancel_payroll_tasks(p_year_month text, p_corp_id uuid, p_reason text, p_cancel_signatures boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid; r jsonb;
begin
  v_uid := public.payroll_corp_gate(p_corp_id);
  r := public.hq_cancel_payroll_tasks__impl(p_year_month, p_corp_id, p_reason, p_cancel_signatures);
  perform public.payroll_corp_log(v_uid, p_corp_id, 'payroll.finalize_cancel', p_year_month, jsonb_build_object('cancel_signatures', p_cancel_signatures));
  return r;
end $$;

create or replace function public.payroll_finalized_status(p_year_month text, p_corp_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.payroll_corp_gate(p_corp_id);
  return public.payroll_finalized_status__impl(p_year_month, p_corp_id);
end $$;

create or replace function public.hr_payroll_wage_guard_status(p_year_month text, p_corp_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.payroll_corp_gate(p_corp_id);
  return public.hr_payroll_wage_guard_status__impl(p_year_month, p_corp_id);
end $$;

create or replace function public.hr_payroll_wage_hold_release_request(p_year_month text, p_corp_id uuid, p_user uuid, p_reason text, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid; r jsonb;
begin
  v_uid := public.payroll_corp_gate(p_corp_id, p_actor);
  r := public.hr_payroll_wage_hold_release_request__impl(p_year_month, p_corp_id, p_user, p_reason, p_actor);
  if coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, p_corp_id, 'payroll.wage_hold_release_request', p_year_month); end if;
  return r;
end $$;

-- 承認・取り下げは、解除の行の法人で確認（行が無いときは元の関数が「見つかりません」を返す）
create or replace function public.hr_payroll_wage_hold_release_decide(p_release uuid, p_decision text, p_comment text default null, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_ym text; v_uid uuid; r jsonb;
begin
  select w.corporation_id, w.year_month into v_corp, v_ym from public.payroll_wage_hold_releases w where w.id = p_release;
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp, p_actor); end if;
  r := public.hr_payroll_wage_hold_release_decide__impl(p_release, p_decision, p_comment, p_actor);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then
    perform public.payroll_corp_log(v_uid, v_corp, 'payroll.wage_hold_release_decide', v_ym, jsonb_build_object('decision', p_decision));
  end if;
  return r;
end $$;

create or replace function public.hr_payroll_wage_hold_release_cancel(p_release uuid, p_comment text default null, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_corp uuid; v_ym text; v_uid uuid; r jsonb;
begin
  select w.corporation_id, w.year_month into v_corp, v_ym from public.payroll_wage_hold_releases w where w.id = p_release;
  if v_corp is not null then v_uid := public.payroll_corp_gate(v_corp, p_actor); end if;
  r := public.hr_payroll_wage_hold_release_cancel__impl(p_release, p_comment, p_actor);
  if v_corp is not null and coalesce(r ->> 'ok', 'true') <> 'false' then perform public.payroll_corp_log(v_uid, v_corp, 'payroll.wage_hold_release_cancel', v_ym); end if;
  return r;
end $$;

-- 5) 権限（元と同じ: ログイン済みとサーバーだけ）
revoke all on function public.hq_create_payroll_tasks(text, text, uuid) from public, anon;
grant execute on function public.hq_create_payroll_tasks(text, text, uuid) to authenticated, service_role;
revoke all on function public.hq_cancel_payroll_preview(text, uuid) from public, anon;
grant execute on function public.hq_cancel_payroll_preview(text, uuid) to authenticated, service_role;
revoke all on function public.hq_cancel_payroll_tasks(text, uuid, text, boolean) from public, anon;
grant execute on function public.hq_cancel_payroll_tasks(text, uuid, text, boolean) to authenticated, service_role;
revoke all on function public.payroll_finalized_status(text, uuid) from public, anon;
grant execute on function public.payroll_finalized_status(text, uuid) to authenticated, service_role;
revoke all on function public.hr_payroll_wage_guard_status(text, uuid) from public, anon;
grant execute on function public.hr_payroll_wage_guard_status(text, uuid) to authenticated, service_role;
revoke all on function public.hr_payroll_wage_hold_release_request(text, uuid, uuid, text, uuid) from public, anon;
grant execute on function public.hr_payroll_wage_hold_release_request(text, uuid, uuid, text, uuid) to authenticated, service_role;
revoke all on function public.hr_payroll_wage_hold_release_decide(uuid, text, text, uuid) from public, anon;
grant execute on function public.hr_payroll_wage_hold_release_decide(uuid, text, text, uuid) to authenticated, service_role;
revoke all on function public.hr_payroll_wage_hold_release_cancel(uuid, text, uuid) from public, anon;
grant execute on function public.hr_payroll_wage_hold_release_cancel(uuid, text, uuid) to authenticated, service_role;

-- 6) 注意書き（次に別の担当が、古い SQL で元の名前の関数を上書きしないように）
comment on function public.hq_create_payroll_tasks(text, text, uuid) is '入口（24番・2026-12-16）。本体は hq_create_payroll_tasks__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.hq_cancel_payroll_preview(text, uuid) is '入口（24番・2026-12-16）。本体は hq_cancel_payroll_preview__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.hq_cancel_payroll_tasks(text, uuid, text, boolean) is '入口（24番・2026-12-16）。本体は hq_cancel_payroll_tasks__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.payroll_finalized_status(text, uuid) is '入口（24番・2026-12-16）。本体は payroll_finalized_status__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.hr_payroll_wage_guard_status(text, uuid) is '入口（24番・2026-12-16）。本体は hr_payroll_wage_guard_status__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.hr_payroll_wage_hold_release_request(text, uuid, uuid, text, uuid) is '入口（24番・2026-12-16）。本体は hr_payroll_wage_hold_release_request__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.hr_payroll_wage_hold_release_decide(uuid, text, text, uuid) is '入口（24番・2026-12-16）。本体は hr_payroll_wage_hold_release_decide__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';
comment on function public.hr_payroll_wage_hold_release_cancel(uuid, text, uuid) is '入口（24番・2026-12-16）。本体は hr_payroll_wage_hold_release_cancel__impl。古い SQL で create or replace すると、会社の確認と記録が消える。戻すときは 2026-12-16_payroll_corp_guard_ROLLBACK.sql。';

commit;
