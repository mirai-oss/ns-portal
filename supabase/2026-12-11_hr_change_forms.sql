-- 人事変更の申請（店長・社員から出す）  2026-12-11（担当D・社長依頼）
--   第1段階: 給料の変更(wage)・雇用形態の変更(employment)。第2段階(2026-12-11 追加): 所属の変更(affiliation・本部の1段階)。第3段階(2026-12-11 追加): 交通費の変更(commute・本部→社長。承認後 Mac mini のスマレジ画面操作ジョブで反映し、EF が結果を見に行く)。
--   ・申請 → 本部の確認 → （給料・雇用形態・交通費は）社長の最終承認 → 自動で反映（スマレジ・役職・人件費の配分）。
--   ・通知と承認は Slack「#本部-人事」(hq.jinji) のカードのボタンでもできる。画面（hr-change-form.html）でも同じ操作ができる。
--   ・承認後の反映は EF hr-form-apply（service_role）。失敗したときだけ本部タスクを作る（自動化した処理は本部タスクにしない）。
--   ・適用しただけでは何も変わらない: app_settings.hr_change_form が enabled=false / slack=false。社長・マスターは p_test=true のテスト申請だけ出せる
--     （テストは反映せず、Slack も社長本人への DM のみ）。
--   戻し方: 2026-12-11_hr_change_forms_rollback.sql
begin;

insert into public.app_settings(key, value) values ('hr_change_form', '{"enabled": false, "slack": false}'::jsonb)
on conflict (key) do nothing;

-- ------------------------------------------------------------------ 表
create table if not exists public.hr_change_forms (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('wage','employment','affiliation','commute')),
  user_id uuid not null references public.users(id),
  requested_by uuid not null references public.users(id),
  effective_date date not null,
  reason text not null,
  payload jsonb not null default '{}'::jsonb,
  old_value jsonb,
  needs_ceo boolean not null default true,
  status text not null default 'pending_hq' check (status in ('pending_hq','pending_ceo','approved','applying','applied','failed','rejected','cancelled')),
  hq_by uuid references public.users(id), hq_at timestamptz,
  final_by uuid references public.users(id), final_at timestamptz,
  rejected_by uuid references public.users(id), rejected_at timestamptz, reject_reason text,
  cancelled_at timestamptz,
  apply_requested_at timestamptz, apply_attempts int not null default 0,
  apply_error text, apply_result jsonb, applied_at timestamptz,
  is_test boolean not null default false,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists hr_change_forms_user_idx on public.hr_change_forms(user_id, created_at desc);
create index if not exists hr_change_forms_status_idx on public.hr_change_forms(status) where status in ('pending_hq','pending_ceo','approved','applying','failed');
-- 同じ人・同じ種類で処理中の申請は 1 件だけ（テストは対象外）
create unique index if not exists hr_change_forms_one_open on public.hr_change_forms(user_id, kind)
  where status in ('pending_hq','pending_ceo','approved','applying') and not is_test;

create table if not exists public.hr_change_form_posts (
  form_id uuid primary key references public.hr_change_forms(id) on delete cascade,
  notification_id uuid not null,
  created_at timestamptz not null default now()
);

alter table public.hr_change_forms enable row level security;
alter table public.hr_change_form_posts enable row level security;
revoke all on public.hr_change_forms, public.hr_change_form_posts from public, anon, authenticated;
-- 直接は読ませない（画面は下の RPC 経由）。マスター・本部だけ読める
drop policy if exists hr_change_forms_read on public.hr_change_forms;
create policy hr_change_forms_read on public.hr_change_forms for select to authenticated
  using (exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO','HQ'))));
grant select on public.hr_change_forms to authenticated;

-- ------------------------------------------------------------------ 小さな部品
create or replace function public.hr_form_on(p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select (value ->> p_key)::boolean from public.app_settings where key = 'hr_change_form'), false)
$$;

create or replace function public.hr_form_role_label(p_role text) returns text
language sql immutable as $$
  select case p_role when 'CEO' then '社長' when 'HQ' then '本部' when 'TEAM' then 'チーム長' when 'TENCHO' then '店長' when 'SHAIN' then '社員' when 'AL' then 'アルバイト' else coalesce(p_role, '-') end
$$;
create or replace function public.hr_form_kind_label(p_kind text) returns text
language sql immutable as $$
  select case p_kind when 'wage' then '給料の変更' when 'employment' then '雇用形態の変更' when 'affiliation' then '所属の変更' when 'commute' then '交通費の変更' else p_kind end
$$;
create or replace function public.hr_form_status_label(p_status text) returns text
language sql immutable as $$
  select case p_status when 'pending_hq' then '本部の確認待ち' when 'pending_ceo' then '社長の最終承認待ち' when 'approved' then '承認済み（反映中）'
    when 'applying' then '反映中' when 'applied' then '反映済み' when 'failed' then '反映に失敗' when 'rejected' then '却下' when 'cancelled' then '取り下げ' else p_status end
$$;
create or replace function public.hr_form_div_label(p_div int) returns text
language sql immutable as $$ select case p_div when 0 then '時給' when 1 then '日給' when 2 then '月給' else '-' end $$;
create or replace function public.hr_form_pay_label(p text) returns text
language sql immutable as $$ select case p when 'per_shift' then '1出勤ごと' when 'per_day' then '1日ごと' when 'monthly' then '月額' else coalesce(p, '-') end $$;
create or replace function public.hr_form_yen(p numeric) returns text
language sql immutable as $$ select to_char(round(coalesce(p, 0)), 'FM999,999,999,990') || '円' $$;
create or replace function public.hr_form_ymd(p date) returns text
language sql immutable as $$ select coalesce(to_char(p, 'YYYY/MM/DD'), '-') $$;

-- 呼んだ人が「本部・社長・マスター」か／「社長・マスター」か
create or replace function public.hr_form_is_approver(p_user uuid default auth.uid()) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select u.is_active and (u.is_master or u.role in ('CEO','HQ')) from public.users u where u.id = p_user), false)
$$;
create or replace function public.hr_form_is_ceo(p_user uuid default auth.uid()) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select u.is_active and (u.is_master or u.role = 'CEO') from public.users u where u.id = p_user), false)
$$;
-- 申請できる人（店長・社員・チーム長・本部・社長・マスター。アルバイトは不可）
create or replace function public.hr_form_can_request(p_user uuid default auth.uid()) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select u.is_active and (u.is_master or u.role in ('CEO','HQ','TEAM','TENCHO','SHAIN')) from public.users u where u.id = p_user), false)
$$;
-- 申請できる店舗（所属店舗。チーム長はチームの店舗も。本部・社長・マスターは全店舗）
create or replace function public.hr_form_my_store_ids(p_user uuid default auth.uid()) returns uuid[]
language plpgsql stable security definer set search_path = public as $$
declare u public.users%rowtype;
begin
  select * into u from public.users where id = p_user and is_active;
  if u.id is null then return '{}'; end if;
  if u.is_master or u.role in ('CEO','HQ') then return coalesce((select array_agg(id) from public.stores), '{}'); end if;
  if u.role = 'TEAM' then return coalesce(public.team_store_ids(u.team_id), '{}') || coalesce(public.user_store_ids(u.id), '{}'); end if;
  return coalesce(public.user_store_ids(u.id), '{}');
end $$;

-- 申請の中身を画面・Slack 共通の「行」にする（変更前→変更後）
create or replace function public.hr_form_lines(f public.hr_change_forms) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  p jsonb := f.payload; o jsonb := coalesce(f.old_value, '{}'::jsonb); v_lines jsonb := '[]'::jsonb;
  v_contract text; v_old text; v_new text; v_alloc text; a jsonb;
begin
  select coalesce(label, contract_id) into v_contract from public.smaregi_contracts where contract_id = p ->> 'contract_id';
  if f.kind = 'commute' then
    v_old := case when jsonb_typeof(o -> 'commute') = 'object'
      then public.hr_form_pay_label(o -> 'commute' ->> 'pay_type') || ' ' || public.hr_form_yen((o -> 'commute' ->> 'amount')::numeric)
           || case when (o -> 'commute' ->> 'cap_amount') is not null then '（月額上限 ' || public.hr_form_yen((o -> 'commute' ->> 'cap_amount')::numeric) || '）' else '' end
      else '（登録なし）' end;
    v_new := public.hr_form_pay_label(p ->> 'pay_type') || ' ' || public.hr_form_yen((p ->> 'amount')::numeric)
           || case when (p ->> 'cap_amount') is not null then '（月額上限 ' || public.hr_form_yen((p ->> 'cap_amount')::numeric) || '）' else '' end;
    v_lines := jsonb_build_array(jsonb_build_object('label', '契約', 'value', coalesce(v_contract, '-')),
      jsonb_build_object('label', '変更前の交通費', 'value', v_old), jsonb_build_object('label', '変更後の交通費', 'value', v_new));
  end if;
  if f.kind = 'affiliation' then
    v_lines := jsonb_build_array(
      jsonb_build_object('label', '変更前の所属', 'value', coalesce((select string_agg(x, '、') from jsonb_array_elements_text(o -> 'stores') x), '（なし）')),
      jsonb_build_object('label', '変更後の所属', 'value', coalesce((select string_agg(s.name || case when s.id = (p ->> 'primary')::uuid then '（主）' else '' end, '、' order by (s.id = (p ->> 'primary')::uuid) desc, s.name)
                                                               from public.stores s where s.id in (select (jsonb_array_elements_text(p -> 'stores'))::uuid)), '-')));
    if jsonb_typeof(p -> 'allocations') = 'array' and jsonb_array_length(p -> 'allocations') > 0 then
      v_alloc := '';
      for a in select value from jsonb_array_elements(p -> 'allocations') loop
        v_alloc := v_alloc || case when v_alloc = '' then '' else ' ／ ' end
          || coalesce((select name from public.stores where id = (a ->> 'store_id')::uuid), '?') || ' ' || public.hr_form_yen((a ->> 'amount')::numeric);
      end loop;
      v_lines := v_lines || jsonb_build_array(jsonb_build_object('label', '店舗ごとの振り分け（基本給）', 'value', v_alloc));
    end if;
  end if;
  if f.kind in ('wage','employment') then
    v_new := public.hr_form_div_label((p ->> 'division')::int) || ' ' || public.hr_form_yen((p ->> 'wage')::numeric)
      || case when (p ->> 'holiday_wage') is not null then '（休日 ' || public.hr_form_yen((p ->> 'holiday_wage')::numeric) || '）' else '' end;
    if o -> 'wage' is not null and jsonb_typeof(o -> 'wage') = 'object' then
      v_old := public.hr_form_div_label((o -> 'wage' ->> 'division')::int) || ' ' || public.hr_form_yen((o -> 'wage' ->> 'wage')::numeric)
        || case when (o -> 'wage' ->> 'holiday_wage') is not null then '（休日 ' || public.hr_form_yen((o -> 'wage' ->> 'holiday_wage')::numeric) || '）' else '' end;
    else v_old := '（登録なし）'; end if;
    if f.kind = 'employment' then
      v_lines := v_lines || jsonb_build_array(jsonb_build_object('label', '役職', 'value',
        public.hr_form_role_label(o ->> 'role') || ' → ' || public.hr_form_role_label(p ->> 'to_role')));
    end if;
    v_lines := v_lines || jsonb_build_array(
      jsonb_build_object('label', '契約', 'value', coalesce(v_contract, '-')),
      jsonb_build_object('label', '変更前の賃金', 'value', v_old),
      jsonb_build_object('label', '変更後の賃金', 'value', v_new));
    if f.kind = 'employment' and jsonb_typeof(p -> 'allocations') = 'array' and jsonb_array_length(p -> 'allocations') > 0 then
      v_alloc := '';
      for a in select value from jsonb_array_elements(p -> 'allocations') loop
        v_alloc := v_alloc || case when v_alloc = '' then '' else ' ／ ' end
          || coalesce((select name from public.stores where id = (a ->> 'store_id')::uuid), '?') || ' ' || public.hr_form_yen((a ->> 'amount')::numeric);
      end loop;
      v_lines := v_lines || jsonb_build_array(jsonb_build_object('label', '店舗ごとの振り分け（基本給）', 'value', v_alloc));
    end if;
  end if;
  return v_lines;
end $$;

-- ------------------------------------------------------------------ 画面用の読み取り
create or replace function public.hr_form_context() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u public.users%rowtype;
begin
  select * into u from public.users where id = auth.uid() and is_active;
  if u.id is null then return jsonb_build_object('ok', false, 'message', 'ログインが必要です'); end if;
  return jsonb_build_object('ok', true, 'enabled', public.hr_form_on('enabled'),
    'me', jsonb_build_object('id', u.id, 'name', u.name, 'role', u.role, 'is_master', coalesce(u.is_master, false)),
    'can_request', public.hr_form_can_request(u.id), 'can_approve', public.hr_form_is_approver(u.id), 'is_ceo', public.hr_form_is_ceo(u.id),
    'stores', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) order by s.name) from public.stores s where s.id = any (public.hr_form_my_store_ids(u.id))), '[]'::jsonb),
    'all_stores', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) order by s.name) from public.stores s where coalesce(s.is_active, true)), '[]'::jsonb),
    'contracts', coalesce((select jsonb_agg(jsonb_build_object('contract_id', c.contract_id, 'label', c.label) order by c.label) from public.smaregi_contracts c where c.is_active), '[]'::jsonb));
end $$;

create or replace function public.hr_form_targets() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u public.users%rowtype; v_stores uuid[]; v_all boolean;
begin
  select * into u from public.users where id = auth.uid() and is_active;
  if u.id is null or not public.hr_form_can_request(u.id) then return '[]'::jsonb; end if;
  v_stores := public.hr_form_my_store_ids(u.id);
  v_all := u.is_master or u.role in ('CEO','HQ');
  return coalesce((select jsonb_agg(t.x order by t.x ->> 'name') from (
    select jsonb_build_object('user_id', x.id, 'name', x.name, 'role', x.role, 'role_label', public.hr_form_role_label(x.role),
      'store_names', coalesce((select jsonb_agg(s.name order by us.is_primary desc, s.name) from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = x.id), '[]'::jsonb),
      'store_ids', coalesce((select jsonb_agg(s.id order by us.is_primary desc, s.name) from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = x.id), '[]'::jsonb),
      'commute_now', coalesce((select jsonb_agg(jsonb_build_object('contract_id', k.contract_id, 'pay_type', k.pay_type, 'amount', k.amount, 'cap_amount', k.cap_amount, 'effective_date', k.effective_date))
                                 from (select distinct on (cs.contract_id) cs.* from public.employee_commute_settings cs
                                        where cs.user_id = x.id and cs.sync_status in ('synced','manual','queued','pending') and cs.effective_date <= (now() at time zone 'Asia/Tokyo')::date
                                        order by cs.contract_id, cs.effective_date desc, cs.created_at desc) k), '[]'::jsonb),
      'monthly_wage', (select w.wage from public.employee_wage_settings w where w.user_id = x.id and w.division = 2 and w.effective_date <= (now() at time zone 'Asia/Tokyo')::date
                        order by w.effective_date desc limit 1),
      'contracts', coalesce((select jsonb_agg(jsonb_build_object('contract_id', l.contract_id, 'label', c.label) order by c.label)
                               from public.employee_smaregi_links l join public.smaregi_contracts c on c.contract_id = l.contract_id
                              where l.user_id = x.id and l.effective_to is null), '[]'::jsonb)) x
      from public.users x
     where x.is_active and x.id <> u.id and x.role <> 'CEO' and not coalesce(x.is_master, false)
       and (v_all or exists (select 1 from public.user_stores us where us.user_id = x.id and us.store_id = any (v_stores)))
  ) t), '[]'::jsonb);
end $$;

create or replace function public.hr_form_item_json(f public.hr_change_forms, p_viewer uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_appr boolean := public.hr_form_is_approver(p_viewer); v_ceo boolean := public.hr_form_is_ceo(p_viewer);
        v_can_decide boolean := false;
begin
  if f.status = 'pending_hq' then v_can_decide := v_appr and (f.requested_by <> p_viewer or f.is_test);
  elsif f.status = 'pending_ceo' then v_can_decide := v_ceo and (f.requested_by <> p_viewer or f.is_test); end if;
  return jsonb_build_object('id', f.id, 'kind', f.kind, 'kind_label', public.hr_form_kind_label(f.kind),
    'status', f.status, 'status_label', case when f.status = 'approved' and f.kind = 'affiliation' and f.effective_date > (now() at time zone 'Asia/Tokyo')::date
                                          then '承認済み（' || public.hr_form_ymd(f.effective_date) || ' に反映）' else public.hr_form_status_label(f.status) end,
    'stage_label', case f.status when 'pending_hq' then '① 本部の確認' when 'pending_ceo' then '② 社長の最終承認' else public.hr_form_status_label(f.status) end,
    'target_name', (select name from public.users where id = f.user_id), 'requester_name', (select name from public.users where id = f.requested_by),
    'requested_at', f.created_at, 'effective_date', f.effective_date, 'reason', f.reason, 'lines', public.hr_form_lines(f),
    'hq_by_name', (select name from public.users where id = f.hq_by), 'hq_at', f.hq_at,
    'final_by_name', (select name from public.users where id = f.final_by), 'final_at', f.final_at,
    'reject_reason', f.reject_reason, 'apply_error', f.apply_error, 'applied_at', f.applied_at,
    'can_decide', v_can_decide, 'can_cancel', (f.requested_by = p_viewer and f.status in ('pending_hq','pending_ceo')), 'is_test', f.is_test);
end $$;

create or replace function public.hr_form_list(p_scope text default 'mine') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_me uuid := auth.uid();
begin
  if v_me is null or not exists (select 1 from public.users where id = v_me and is_active) then return '[]'::jsonb; end if;
  if p_scope = 'mine' then
    return coalesce((select jsonb_agg(public.hr_form_item_json(f, v_me) order by f.created_at desc) from (select * from public.hr_change_forms where requested_by = v_me order by created_at desc limit 100) f), '[]'::jsonb);
  end if;
  if not public.hr_form_is_approver(v_me) then return '[]'::jsonb; end if;
  if p_scope = 'open' then
    return coalesce((select jsonb_agg(public.hr_form_item_json(f, v_me) order by f.created_at) from public.hr_change_forms f where f.status in ('pending_hq','pending_ceo','approved','applying','failed')), '[]'::jsonb);
  end if;
  return coalesce((select jsonb_agg(public.hr_form_item_json(f, v_me) order by f.created_at desc) from (select * from public.hr_change_forms order by created_at desc limit 100) f), '[]'::jsonb);
end $$;

-- ------------------------------------------------------------------ 申請
create or replace function public.hr_form_submit(p_kind text, p_user uuid, p_effective_date date, p_reason text, p_payload jsonb, p_test boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  me public.users%rowtype; t public.users%rowtype; v_today date := (now() at time zone 'Asia/Tokyo')::date;
  v_stores uuid[]; v_contract text; v_div int; v_wage int; v_hol int; v_to text; v_sum bigint := 0; a jsonb; v_old jsonb; v_wage_old jsonb;
  v_id uuid; v_reason text := btrim(coalesce(p_reason, '')); v_new_stores uuid[]; v_primary uuid; v_monthly int; v_old_ids uuid[]; v_pl jsonb; v_pay text; v_amt int; v_cap int; v_commute_old jsonb;
begin
  select * into me from public.users where id = auth.uid() and is_active;
  if me.id is null then return jsonb_build_object('ok', false, 'message', 'ログインが必要です'); end if;
  if not public.hr_form_can_request(me.id) then return jsonb_build_object('ok', false, 'message', '申請できるのは、店長・社員・チーム長・本部です'); end if;
  if coalesce(p_test, false) and not public.hr_form_is_ceo(me.id) then return jsonb_build_object('ok', false, 'message', 'テスト申請は社長・マスターだけです'); end if;
  if not coalesce(p_test, false) and not public.hr_form_on('enabled') and not public.hr_form_is_ceo(me.id) then
    return jsonb_build_object('ok', false, 'message', 'この申請フォームは、まだ公開前です（本部のテスト中）'); end if;
  if p_kind not in ('wage','employment','affiliation','commute') then return jsonb_build_object('ok', false, 'message', 'この種類の申請は、まだ準備中です'); end if;
  select * into t from public.users where id = p_user and is_active;
  if t.id is null then return jsonb_build_object('ok', false, 'message', '対象の従業員が見つかりません'); end if;
  if t.id = me.id and not coalesce(p_test, false) then return jsonb_build_object('ok', false, 'message', '自分の申請は出せません。本部に相談してください'); end if;
  if t.role = 'CEO' or coalesce(t.is_master, false) then return jsonb_build_object('ok', false, 'message', 'この人の変更は、このフォームでは申請できません'); end if;
  v_stores := public.hr_form_my_store_ids(me.id);
  if not (me.is_master or me.role in ('CEO','HQ')) and not exists (select 1 from public.user_stores us where us.user_id = t.id and us.store_id = any (v_stores)) then
    return jsonb_build_object('ok', false, 'message', 'あなたの店舗の従業員ではありません'); end if;
  if v_reason = '' then return jsonb_build_object('ok', false, 'message', '理由を入れてください'); end if;
  if char_length(v_reason) > 300 then return jsonb_build_object('ok', false, 'message', '理由は300文字までです'); end if;
  if p_effective_date is null or p_effective_date < v_today - 45 or p_effective_date > v_today + 366 then
    return jsonb_build_object('ok', false, 'message', '適用開始日は、45日前から1年先までの日付にしてください'); end if;
  if jsonb_typeof(p_payload) is distinct from 'object' then return jsonb_build_object('ok', false, 'message', '申請の内容が正しくありません'); end if;

  if p_kind in ('wage','employment') then
  v_contract := p_payload ->> 'contract_id';
  if v_contract is null or not exists (select 1 from public.employee_smaregi_links l where l.user_id = t.id and l.contract_id = v_contract and l.effective_to is null) then
    return jsonb_build_object('ok', false, 'message', 'この人はその契約（会社）のスマレジに登録されていません'); end if;
  if (p_payload ->> 'division') !~ '^[012]$' then return jsonb_build_object('ok', false, 'message', '時給・日給・月給のどれかを選んでください'); end if;
  v_div := (p_payload ->> 'division')::int;
  if (p_payload ->> 'wage') !~ '^\d{1,9}$' or (p_payload ->> 'wage')::bigint <= 0 then return jsonb_build_object('ok', false, 'message', '金額を正しく入れてください'); end if;
  v_wage := (p_payload ->> 'wage')::int;
  if v_div = 0 and v_wage > 100000 then return jsonb_build_object('ok', false, 'message', '時給が大きすぎます。月給の人は「月給」を選んでください'); end if;
  if v_div = 1 and v_wage > 1000000 then return jsonb_build_object('ok', false, 'message', '日給が大きすぎます'); end if;
  if v_div in (1, 2) and extract(day from p_effective_date) <> 1 then return jsonb_build_object('ok', false, 'message', '月給・日給の適用開始日は、月の1日にしてください'); end if;
  if (p_payload ->> 'holiday_wage') is not null then
    if v_div <> 0 or (p_payload ->> 'holiday_wage') !~ '^\d{1,6}$' then return jsonb_build_object('ok', false, 'message', '休日の時給は、時給のときだけ入れられます'); end if;
    v_hol := (p_payload ->> 'holiday_wage')::int;
  end if;

  if p_kind = 'employment' then
    v_to := p_payload ->> 'to_role';
    if v_to not in ('AL','SHAIN') or t.role not in ('AL','SHAIN') then return jsonb_build_object('ok', false, 'message', '雇用形態の変更は、アルバイトと社員の間だけです'); end if;
    if v_to = t.role then return jsonb_build_object('ok', false, 'message', 'すでにその雇用形態です'); end if;
    if p_effective_date > (date_trunc('month', v_today) + interval '1 month')::date then
      return jsonb_build_object('ok', false, 'message', '雇用形態の変更の適用開始日は、来月1日までにしてください（それより先は、その月が近づいてから申請してください）'); end if;
    if v_to = 'SHAIN' and v_div <> 2 then return jsonb_build_object('ok', false, 'message', '社員は月給にしてください'); end if;
    if v_to = 'AL' and v_div <> 0 then return jsonb_build_object('ok', false, 'message', 'アルバイトは時給にしてください'); end if;
    if v_to = 'SHAIN' then
      if jsonb_typeof(p_payload -> 'allocations') is distinct from 'array' or jsonb_array_length(p_payload -> 'allocations') = 0 then
        return jsonb_build_object('ok', false, 'message', '店舗ごとの振り分け（基本給）を入れてください'); end if;
      for a in select value from jsonb_array_elements(p_payload -> 'allocations') loop
        if (a ->> 'amount') !~ '^\d{1,9}$' then return jsonb_build_object('ok', false, 'message', '振り分けの金額が正しくありません'); end if;
        if (a ->> 'store_id') !~ '^[0-9a-f-]{36}$' or not exists (select 1 from public.user_stores us where us.user_id = t.id and us.store_id = (a ->> 'store_id')::uuid) then
          return jsonb_build_object('ok', false, 'message', '振り分けに、この人の所属ではない店舗が入っています'); end if;
        v_sum := v_sum + (a ->> 'amount')::bigint;
      end loop;
      if v_sum <> v_wage then return jsonb_build_object('ok', false, 'message', format('振り分けの合計（%s円）が月給（%s円）と合っていません', v_sum, v_wage)); end if;
    end if;
  end if;
  end if;

  if p_kind = 'commute' then
    v_contract := p_payload ->> 'contract_id';
    if v_contract is null or not exists (select 1 from public.employee_smaregi_links l where l.user_id = t.id and l.contract_id = v_contract and l.effective_to is null) then
      return jsonb_build_object('ok', false, 'message', 'この人はその契約（会社）のスマレジに登録されていません'); end if;
    v_pay := p_payload ->> 'pay_type';
    if v_pay not in ('per_shift','per_day','monthly') then return jsonb_build_object('ok', false, 'message', '支給のしかた（1出勤ごと・1日ごと・月額）を選んでください'); end if;
    if (p_payload ->> 'amount') !~ '^\d{1,7}$' then return jsonb_build_object('ok', false, 'message', '金額を正しく入れてください（0円なら交通費なし）'); end if;
    v_amt := (p_payload ->> 'amount')::int;
    if v_pay = 'monthly' and v_amt > 200000 then return jsonb_build_object('ok', false, 'message', '月額が大きすぎます'); end if;
    if v_pay <> 'monthly' and v_amt > 10000 then return jsonb_build_object('ok', false, 'message', '1回あたりの金額が大きすぎます。月額で支給する場合は「月額」を選んでください'); end if;
    if (p_payload ->> 'cap_amount') is not null then
      if v_pay = 'monthly' or (p_payload ->> 'cap_amount') !~ '^\d{1,7}$' or (p_payload ->> 'cap_amount')::int > 200000 then
        return jsonb_build_object('ok', false, 'message', '月額上限は、1出勤ごと・1日ごとのときだけ入れられます'); end if;
      v_cap := (p_payload ->> 'cap_amount')::int;
    end if;
    if extract(day from p_effective_date) <> 1 then return jsonb_build_object('ok', false, 'message', '交通費の適用開始日は、月の1日にしてください'); end if;
    select jsonb_build_object('pay_type', cs.pay_type, 'amount', cs.amount, 'cap_amount', cs.cap_amount, 'effective_date', cs.effective_date) into v_commute_old
      from public.employee_commute_settings cs where cs.user_id = t.id and cs.contract_id = v_contract and cs.effective_date <= p_effective_date
       and cs.sync_status in ('synced','manual','queued','pending') order by cs.effective_date desc, cs.created_at desc limit 1;
  end if;

  if p_kind = 'affiliation' then
    if t.role not in ('AL','SHAIN','TENCHO','TEAM','HQ') then return jsonb_build_object('ok', false, 'message', 'この人の所属は、このフォームでは変更できません'); end if;
    if jsonb_typeof(p_payload -> 'stores') is distinct from 'array' or jsonb_array_length(p_payload -> 'stores') = 0 then
      return jsonb_build_object('ok', false, 'message', '所属の店舗を1つ以上選んでください'); end if;
    if (p_payload ->> 'primary') !~ '^[0-9a-f-]{36}$' then return jsonb_build_object('ok', false, 'message', '主な所属を選んでください'); end if;
    begin
      select array_agg(distinct x::uuid) into v_new_stores from jsonb_array_elements_text(p_payload -> 'stores') x;
    exception when others then return jsonb_build_object('ok', false, 'message', '店舗の指定が正しくありません'); end;
    v_primary := (p_payload ->> 'primary')::uuid;
    if not (v_primary = any (v_new_stores)) then return jsonb_build_object('ok', false, 'message', '主な所属は、選んだ店舗の中から選んでください'); end if;
    if (select count(*) from public.stores s where s.id = any (v_new_stores) and coalesce(s.is_active, true)) <> cardinality(v_new_stores) then
      return jsonb_build_object('ok', false, 'message', '存在しない（または営業していない）店舗が入っています'); end if;
    select array_agg(us.store_id) into v_old_ids from public.user_stores us where us.user_id = t.id;
    if coalesce(v_old_ids, '{}') @> v_new_stores and v_new_stores @> coalesce(v_old_ids, '{}')
       and exists (select 1 from public.user_stores us where us.user_id = t.id and us.is_primary and us.store_id = v_primary) then
      return jsonb_build_object('ok', false, 'message', 'いまの所属と同じです'); end if;
    select w.wage into v_monthly from public.employee_wage_settings w
     where w.user_id = t.id and w.division = 2 and w.effective_date <= p_effective_date order by w.effective_date desc limit 1;
    if t.role = 'SHAIN' and v_monthly is not null then
      if jsonb_typeof(p_payload -> 'allocations') is distinct from 'array' or jsonb_array_length(p_payload -> 'allocations') = 0 then
        return jsonb_build_object('ok', false, 'message', '社員なので、店舗ごとの振り分け（基本給）を入れてください'); end if;
      for a in select value from jsonb_array_elements(p_payload -> 'allocations') loop
        if (a ->> 'amount') !~ '^\d{1,9}$' or (a ->> 'store_id') !~ '^[0-9a-f-]{36}$' or not ((a ->> 'store_id')::uuid = any (v_new_stores)) then
          return jsonb_build_object('ok', false, 'message', '振り分けの内容が正しくありません（選んだ店舗だけ入れてください）'); end if;
        v_sum := v_sum + (a ->> 'amount')::bigint;
      end loop;
      if v_sum <> v_monthly then return jsonb_build_object('ok', false, 'message', format('振り分けの合計（%s円）が月給（%s円）と合っていません', v_sum, v_monthly)); end if;
    end if;
  end if;

  -- 変更前の値（適用開始日時点の賃金・役職・所属）を控える
  select jsonb_build_object('division', w.division, 'wage', w.wage, 'holiday_wage', w.holiday_wage, 'effective_date', w.effective_date) into v_wage_old
    from public.employee_wage_settings w where w.user_id = t.id and w.contract_id = v_contract and w.effective_date <= p_effective_date
   order by w.effective_date desc, (w.store_id is null) desc limit 1;
  v_old := jsonb_build_object('role', t.role, 'wage', v_wage_old,
    'stores', coalesce((select jsonb_agg(s.name order by us.is_primary desc, s.name) from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = t.id), '[]'::jsonb),
    'store_ids', coalesce((select jsonb_agg(us.store_id order by us.is_primary desc) from public.user_stores us where us.user_id = t.id), '[]'::jsonb),
    'commute', v_commute_old);
  v_pl := case when p_kind = 'commute'
    then jsonb_strip_nulls(jsonb_build_object('contract_id', v_contract, 'pay_type', v_pay, 'amount', v_amt, 'cap_amount', v_cap))
    when p_kind = 'affiliation'
    then jsonb_build_object('stores', to_jsonb(v_new_stores), 'primary', v_primary,
           'allocations', case when t.role = 'SHAIN' and v_monthly is not null then p_payload -> 'allocations' else null end)
    else jsonb_strip_nulls(jsonb_build_object('contract_id', v_contract, 'division', v_div, 'wage', v_wage, 'holiday_wage', v_hol,
              'to_role', v_to, 'allocations', case when p_kind = 'employment' and v_to = 'SHAIN' then p_payload -> 'allocations' else null end)) end;

  begin
    insert into public.hr_change_forms(kind, user_id, requested_by, effective_date, reason, payload, old_value, needs_ceo, is_test)
    values (p_kind, t.id, me.id, p_effective_date, v_reason,
            v_pl, v_old, (p_kind <> 'affiliation'), coalesce(p_test, false))
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'message', 'この人の同じ種類の申請が、すでに処理中です。終わるまでお待ちください');
  end;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.hr_form_cancel(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f public.hr_change_forms%rowtype;
begin
  select * into f from public.hr_change_forms where id = p_id for update;
  if not found or f.requested_by is distinct from auth.uid() then return jsonb_build_object('ok', false, 'message', '取り下げできる申請が見つかりません'); end if;
  if f.status not in ('pending_hq','pending_ceo') then return jsonb_build_object('ok', false, 'message', 'もう処理が進んでいるため、取り下げできません'); end if;
  update public.hr_change_forms set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'message', '取り下げました');
end $$;

-- ------------------------------------------------------------------ 承認・却下（画面と Slack の共通の本体）
create or replace function public.hr_form_apply_kick(p_id uuid) returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/hr-form-apply';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text;
begin
  select value into v_secret from public.app_secrets where key = 'notify_slack_secret';
  if coalesce(btrim(v_secret), '') = '' then raise warning 'hr_form_apply_kick: notify_slack_secret 未設定'; return; end if;
  perform net.http_post(url := c_fn,
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', btrim(v_secret)),
    body := jsonb_build_object('id', p_id), timeout_milliseconds := 60000);
exception when others then raise warning 'hr_form_apply_kick: %', sqlerrm;
end $$;

create or replace function public.hr_form_decide_core(p_id uuid, p_actor uuid, p_action text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f public.hr_change_forms%rowtype; v_reason text := left(btrim(coalesce(p_reason, '')), 200); v_ceo boolean := public.hr_form_is_ceo(p_actor); v_nm text;
begin
  if p_action not in ('approve','reject') then return jsonb_build_object('ok', false, 'message', '対応していない操作です'); end if;
  if not public.hr_form_is_approver(p_actor) then return jsonb_build_object('ok', false, 'message', 'あなたには承認の権限がありません（本部・社長のみ）'); end if;
  if p_action = 'reject' and v_reason = '' then return jsonb_build_object('ok', false, 'message', '却下の理由を入れてください'); end if;
  select * into f from public.hr_change_forms where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'message', '申請が見つかりません'); end if;
  if f.status not in ('pending_hq','pending_ceo') then
    return jsonb_build_object('ok', false, 'message', 'この申請は、すでに「' || public.hr_form_status_label(f.status) || '」です', 'status', f.status); end if;
  if f.requested_by = p_actor and not f.is_test then return jsonb_build_object('ok', false, 'message', '自分の申請は承認できません'); end if;
  if f.status = 'pending_ceo' and not v_ceo then return jsonb_build_object('ok', false, 'message', 'この段階は社長の最終承認です'); end if;

  if p_action = 'reject' then
    update public.hr_change_forms set status = 'rejected', rejected_by = p_actor, rejected_at = now(), reject_reason = v_reason, updated_at = now() where id = p_id;
    return jsonb_build_object('ok', true, 'status', 'rejected', 'message', '却下しました');
  end if;

  if f.status = 'pending_hq' and f.needs_ceo and not v_ceo then
    update public.hr_change_forms set status = 'pending_ceo', hq_by = p_actor, hq_at = now(), updated_at = now() where id = p_id;
    perform public.hr_form_slack_thread(p_id, '本部の確認が済みました。社長の最終承認をお願いします。', true);
    return jsonb_build_object('ok', true, 'status', 'pending_ceo', 'message', '本部の確認を済ませました。次は社長の最終承認です');
  end if;

  -- 最終承認（社長が本部の段階で承認したときも、ここで確定）
  update public.hr_change_forms set status = 'approved', hq_by = coalesce(hq_by, p_actor), hq_at = coalesce(hq_at, now()), final_by = p_actor, final_at = now(),
         apply_requested_at = now(), updated_at = now() where id = p_id;
  if f.is_test then
    update public.hr_change_forms set status = 'applied', applied_at = now(), apply_result = jsonb_build_object('test', true, 'note', 'テストのため反映していません'), updated_at = now() where id = p_id;
  elsif f.kind <> 'affiliation' or f.effective_date <= (now() at time zone 'Asia/Tokyo')::date then
    perform public.hr_form_apply_kick(p_id);   -- 所属は適用開始日の朝に反映（10 分おきの巡回が拾う）
  end if;
  return jsonb_build_object('ok', true, 'status', case when f.is_test then 'applied' else 'approved' end, 'message', case when f.is_test then '承認しました（テストのため反映はしていません）' else '承認しました。反映を始めます' end);
end $$;

create or replace function public.hr_form_decide(p_id uuid, p_action text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return jsonb_build_object('ok', false, 'message', 'ログインが必要です'); end if;
  return public.hr_form_decide_core(p_id, auth.uid(), p_action, p_reason);
end $$;

-- Slack のボタンから呼ぶ入口（EF slack-interact。service_role のみ）
create or replace function public.hr_form_slack_decide(p_id uuid, p_actor uuid, p_action text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.onboarding_is_service() then return jsonb_build_object('ok', false, 'message', '権限がありません'); end if;
  return public.hr_form_decide_core(p_id, p_actor, p_action, p_reason);
end $$;

-- ------------------------------------------------------------------ 反映（EF hr-form-apply が呼ぶ。service_role のみ）
-- 1) DB の分（役職・賃金の行・人件費の配分・過去月の区分の据え置き）を 1 つの取引で行う。やり直しても同じ結果になる作り
-- Mac mini の画面操作が書き込み前に照合する期待値（契約・スタッフID・所属事業所）。ui_job_enqueue と同じ作り（ワークフロー無し版）
create or replace function public.hr_form_ui_expected(p_user uuid, p_contract text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_staff text;
begin
  select l.smaregi_staff_id into v_staff from public.employee_smaregi_links l where l.user_id = p_user and l.contract_id = p_contract and l.effective_to is null order by l.effective_from desc limit 1;
  if v_staff is null then return null; end if;
  return jsonb_build_object('expected_contract_id', p_contract, 'expected_staff_id', v_staff,
    'expected_stores', (select coalesce(jsonb_agg(coalesce(
        (select m.external_store_name from public.store_external_mappings m join public.smaregi_contracts c on c.corporation_hint = m.corporation_hint and c.contract_id = p_contract
          where m.store_id = s.id and m.source_system = 'smaregi_timecard' and m.is_active and (m.effective_from is null or m.effective_from <= current_date) and (m.effective_to is null or m.effective_to >= current_date)
          order by m.effective_from desc nulls last limit 1), s.name) order by s.sort_order), '[]'::jsonb)
      from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = p_user),
    'expected_store_ids', (select coalesce(jsonb_agg(x.sid order by x.so), '[]'::jsonb) from (
        select s.sort_order so, (select m.external_store_id from public.store_external_mappings m join public.smaregi_contracts c on c.corporation_hint = m.corporation_hint and c.contract_id = p_contract
            where m.store_id = s.id and m.source_system = 'smaregi_timecard' and m.is_active and (m.effective_from is null or m.effective_from <= current_date) and (m.effective_to is null or m.effective_to >= current_date)
            order by m.effective_from desc nulls last limit 1) sid
        from public.user_stores us join public.stores s on s.id = us.store_id where us.user_id = p_user) x where x.sid is not null));
end $$;

create or replace function public.hr_form_apply_begin(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  f public.hr_change_forms%rowtype; p jsonb; a jsonb; v_ym text; v_old_role text; v_kind_old text; r record; v_exp jsonb; v_setting uuid; v_job uuid;
begin
  if not public.onboarding_is_service() then return jsonb_build_object('ok', false, 'error', '権限がありません'); end if;
  select * into f from public.hr_change_forms where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', '申請が見つかりません'); end if;
  if f.status not in ('approved','applying') then return jsonb_build_object('ok', false, 'skip', true, 'error', '反映の対象ではありません（' || f.status || '）'); end if;
  if f.is_test then return jsonb_build_object('ok', false, 'skip', true, 'error', 'テストは反映しません'); end if;
  p := f.payload;
  -- 交通費は「ジョブ作成→結果待ち」で何度も呼ばれる（巡回）ので、ジョブを作ったあとは回数に数えない
  if f.kind = 'commute' and f.apply_result ->> 'job_id' is not null then
    return jsonb_build_object('ok', true, 'kind', 'commute', 'user_id', f.user_id, 'contract_id', p ->> 'contract_id', 'job_id', f.apply_result ->> 'job_id',
      'pay_type', p ->> 'pay_type', 'amount', (p ->> 'amount')::int, 'cap_amount', nullif(p ->> 'cap_amount', '')::int, 'effective_date', f.effective_date, 'setting_id', f.apply_result ->> 'setting_id');
  end if;
  update public.hr_change_forms set status = 'applying', apply_attempts = apply_attempts + 1, updated_at = now() where id = p_id;
  begin
    perform set_config('employee_change.via_approval', '1', true);   -- 賃金の承認ガードを通す（この申請が承認そのもの）
    if f.kind = 'employment' then
      v_old_role := f.old_value ->> 'role';
      update public.users set role = p ->> 'to_role' where id = f.user_id and role is distinct from (p ->> 'to_role');
    end if;
    if f.kind = 'commute' then
      if coalesce((select value ->> 'smaregi_write_enabled' from public.app_settings where key = 'commute_rules'), 'false') <> 'true' then
        raise exception 'スマレジへの自動書き込みが無効になっています（本部が手作業で反映してください）'; end if;
      v_exp := public.hr_form_ui_expected(f.user_id, p ->> 'contract_id');
      if v_exp is null then raise exception 'スマレジのスタッフ情報が見つかりません'; end if;
      update public.employee_commute_settings set sync_status = case when sync_status in ('pending','queued') then 'manual' else sync_status end, updated_at = now()
       where user_id = f.user_id and contract_id = p ->> 'contract_id' and sync_status in ('pending','queued');
      insert into public.employee_commute_settings(user_id, workflow_id, contract_id, pay_type, effective_date, scope, amount, store_amounts, cap_amount, cap_unit, note, sync_status, created_by)
      values (f.user_id, null, p ->> 'contract_id', p ->> 'pay_type', f.effective_date, 'all', (p ->> 'amount')::int, null, nullif(p ->> 'cap_amount', '')::int, 'month', '人事変更の申請', 'queued', f.final_by)
      returning id into v_setting;
      insert into public.ui_automation_jobs(kind, workflow_id, item_key, user_id, contract_id, smaregi_staff_id, payload, dry_run, requested_by)
      values ('smaregi_commute', null, null, f.user_id, p ->> 'contract_id', v_exp ->> 'expected_staff_id',
              jsonb_build_object('setting_id', v_setting, 'pay_type', p ->> 'pay_type', 'effective_date', f.effective_date, 'scope', 'all', 'amount', (p ->> 'amount')::int,
                                 'store_amounts', null, 'cap_amount', nullif(p ->> 'cap_amount', '')::int, 'cap_unit', 'month') || v_exp, false, f.final_by)
      returning id into v_job;
      update public.employee_commute_settings set ui_job_id = v_job where id = v_setting;
      insert into public.ui_automation_job_log(job_id, message) values (v_job, '作成: smaregi_commute（人事変更の申請）');
      update public.hr_change_forms set apply_result = jsonb_build_object('job_id', v_job, 'setting_id', v_setting), updated_at = now() where id = p_id;
      return jsonb_build_object('ok', true, 'kind', 'commute', 'user_id', f.user_id, 'contract_id', p ->> 'contract_id', 'job_id', v_job, 'setting_id', v_setting,
        'pay_type', p ->> 'pay_type', 'amount', (p ->> 'amount')::int, 'cap_amount', nullif(p ->> 'cap_amount', '')::int, 'effective_date', f.effective_date);
    end if;
    if f.kind = 'affiliation' then
      v_ym := to_char(f.effective_date, 'YYYY-MM');
      delete from public.user_stores where user_id = f.user_id and store_id not in (select (jsonb_array_elements_text(p -> 'stores'))::uuid);
      insert into public.user_stores(user_id, store_id, is_primary)
        select f.user_id, (x)::uuid, false from jsonb_array_elements_text(p -> 'stores') x
        on conflict (user_id, store_id) do nothing;
      update public.user_stores set is_primary = (store_id = (p ->> 'primary')::uuid) where user_id = f.user_id and is_primary is distinct from (store_id = (p ->> 'primary')::uuid);
      if jsonb_typeof(p -> 'allocations') = 'array' and jsonb_array_length(p -> 'allocations') > 0 then
        delete from public.sf_payroll_allocations where user_id = f.user_id and period_key = v_ym and kind = 'base'
           and store_id not in (select (x ->> 'store_id')::uuid from jsonb_array_elements(p -> 'allocations') x where (x ->> 'amount')::numeric > 0);
        for a in select value from jsonb_array_elements(p -> 'allocations') where (value ->> 'amount')::numeric > 0 loop
          insert into public.sf_payroll_allocations(user_id, store_id, period_key, kind, amount, created_by)
          values (f.user_id, (a ->> 'store_id')::uuid, v_ym, 'base', (a ->> 'amount')::numeric, f.final_by)
          on conflict (user_id, store_id, period_key, kind) do update set amount = excluded.amount, updated_at = now();
        end loop;
      end if;
      return jsonb_build_object('ok', true, 'kind', f.kind, 'user_id', f.user_id);
    end if;
    perform public.hr_save_wage(f.user_id, p ->> 'contract_id', (p ->> 'division')::int, null, (p ->> 'wage')::int,
                                nullif(p ->> 'holiday_wage', '')::int, f.effective_date, f.final_by);
    if f.kind = 'employment' then
      v_ym := to_char(f.effective_date, 'YYYY-MM');
      if p ->> 'to_role' = 'SHAIN' then
        for a in select value from jsonb_array_elements(p -> 'allocations') loop
          insert into public.sf_payroll_allocations(user_id, store_id, period_key, kind, amount, created_by)
          values (f.user_id, (a ->> 'store_id')::uuid, v_ym, 'base', (a ->> 'amount')::numeric, f.final_by)
          on conflict (user_id, store_id, period_key, kind) do update set amount = excluded.amount, updated_at = now();
        end loop;
      end if;
      -- 過去の月は元の区分のまま据え置く（給与仕訳の区分は月ごとの上書きで固定）
      v_kind_old := case when v_old_role = 'AL' then 'parttime' else 'employee' end;
      -- 対象: 取り込み済みの過去の月＋今月から適用月の前月まで（役職は今すぐ変わるので、その間の月も元の区分に固定する）
      for r in select year_month from (
                 select year_month from public.sf_payroll_sync where user_id = f.user_id and year_month < v_ym
                 union
                 select to_char(g, 'YYYY-MM') from generate_series(date_trunc('month', (now() at time zone 'Asia/Tokyo')::date), (f.effective_date - 1), interval '1 month') g
               ) m loop
        insert into public.payroll_kind_overrides(user_id, year_month, kind, updated_by, updated_at)
        values (f.user_id, r.year_month, v_kind_old, f.final_by, now()) on conflict (user_id, year_month) do nothing;
      end loop;
    end if;
  exception when others then
    perform public.hr_form_apply_finish(p_id, false, null, 'DBの反映でエラー: ' || sqlerrm);
    return jsonb_build_object('ok', false, 'error', sqlerrm);
  end;
  return jsonb_build_object('ok', true, 'kind', f.kind, 'user_id', f.user_id, 'contract_id', p ->> 'contract_id',
    'effective_date', f.effective_date, 'division', (p ->> 'division')::int, 'wage', (p ->> 'wage')::int);
end $$;

-- 2) 結果の記録。失敗したときだけ本部タスクを作る
create or replace function public.hr_form_apply_finish(p_id uuid, p_ok boolean, p_result jsonb, p_error text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f public.hr_change_forms%rowtype; v_name text; v_corp text; v_task uuid; v_assignee uuid; v_due date := (now() at time zone 'Asia/Tokyo')::date + 1;
begin
  if not public.onboarding_is_service() and current_user not in ('postgres','supabase_admin') then return jsonb_build_object('ok', false, 'error', '権限がありません'); end if;
  select * into f from public.hr_change_forms where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', '申請が見つかりません'); end if;
  if p_ok then
    update public.hr_change_forms set status = 'applied', applied_at = now(), apply_error = null, apply_result = p_result, updated_at = now() where id = p_id;
    perform public.hr_form_slack_thread(p_id, '✅ 反映しました。' || coalesce(p_result ->> 'summary', ''), false);
    return jsonb_build_object('ok', true);
  end if;
  update public.hr_change_forms set status = 'failed', apply_error = left(coalesce(p_error, '原因不明'), 500), apply_result = p_result, updated_at = now() where id = p_id;
  select name into v_name from public.users where id = f.user_id;
  v_corp := case f.payload ->> 'contract_id' when 'sdm155v1' then 'LiveGate' else 'トーホー' end;
  select id into v_assignee from public.users where name = '青山純' and is_active limit 1;
  if v_assignee is null then select id into v_assignee from public.users where role = 'HQ' and is_active order by created_at limit 1; end if;
  insert into public.hq_tasks(title, corp, freq, target_date, due_date, notes, description, visibility, created_by, related_user_id)
  values ('人事変更の反映に失敗（' || coalesce(v_name, '?') || 'さん・' || public.hr_form_kind_label(f.kind) || '）', v_corp, 'once', (now() at time zone 'Asia/Tokyo')::date, v_due, '',
          '承認済みの申請を自動で反映できませんでした。' || E'\n' || '種類: ' || public.hr_form_kind_label(f.kind) || E'\n' || '適用開始日: ' || public.hr_form_ymd(f.effective_date)
          || E'\n' || '原因: ' || left(coalesce(p_error, '原因不明'), 300) || E'\n' || '申請の詳細は「人事変更の申請」画面で確認できます。', 'all', f.final_by, f.user_id)
  returning id into v_task;
  insert into public.hq_task_steps(task_id, title, assignee_id, sort_order, kind, due_date)
  values (v_task, '原因を確認して、手作業で反映する（または申請画面で「もう一度反映」）', v_assignee, 10, 'step', v_due);
  perform public.hr_form_slack_thread(p_id, '⚠️ 自動で反映できませんでした。本部タスクを作りました。' || E'\n原因：' || public.approval_slack_esc(p_error, 200), false);
  return jsonb_build_object('ok', true, 'task_id', v_task);
end $$;

-- 反映が止まっているもの（EF の呼び出し失敗など）を 10 分おきに再実行。3 回で失敗扱い
create or replace function public.hr_form_apply_retry() returns int
language plpgsql security definer set search_path = public as $$
declare f record; n int := 0;
begin
  for f in select id, apply_attempts, kind, apply_requested_at from public.hr_change_forms
            where status in ('approved','applying') and not is_test and apply_requested_at < now() - interval '5 minutes'
              and (kind <> 'affiliation' or effective_date <= (now() at time zone 'Asia/Tokyo')::date) order by apply_requested_at limit 10 loop
    if f.kind = 'commute' then
      -- 交通費は Mac mini のジョブ待ち。結果を見に行く（6 時間たっても終わらなければ失敗扱い）
      if f.apply_requested_at < now() - interval '6 hours' then
        perform public.hr_form_apply_finish(f.id, false, null, 'スマレジの画面操作が6時間たっても終わりませんでした（Mac mini を確認してください）');
      else perform public.hr_form_apply_kick(f.id); n := n + 1; end if;
    elsif f.apply_attempts >= 3 then
      perform public.hr_form_apply_finish(f.id, false, null, '自動で3回やり直しましたが、反映が終わりませんでした');
    else
      perform public.hr_form_apply_kick(f.id); n := n + 1;
    end if;
  end loop;
  return n;
end $$;

-- ------------------------------------------------------------------ Slack
create or replace function public.hr_form_slack_render(r jsonb, p_status text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c_portal constant text := 'https://mirai-oss.github.io/ns-portal/portal.html?open=hr-change-form';
  f public.hr_change_forms; v_test text; v_icon text; v_state text; v_title text; v_body text; v_value text; v_blocks jsonb; v_summary text; l jsonb; v_trail text := '';
  v_target text; v_req text; v_key text;
begin
  f := jsonb_populate_record(null::public.hr_change_forms, r);
  v_test := case when f.is_test then '【テスト】' else '' end;
  v_icon := case p_status when 'pending_hq' then '🟡' when 'pending_ceo' then '🟠' when 'approved' then '🔵' when 'applying' then '🔵' when 'applied' then '✅' when 'failed' then '⚠️' when 'rejected' then '❌' else '⚪' end;
  v_state := public.hr_form_status_label(p_status);
  v_title := public.hr_form_kind_label(f.kind);
  select name into v_target from public.users where id = f.user_id;
  select name into v_req from public.users where id = f.requested_by;
  v_summary := coalesce(public.approval_slack_esc(v_target, 30), '-');
  v_body := '*' || coalesce(public.approval_slack_esc(v_target, 30), '-') || '*　適用開始 ' || public.hr_form_ymd(f.effective_date)
    || E'\n申請 ' || coalesce(public.approval_slack_esc(v_req, 30), '-') || '　理由：' || public.approval_slack_esc(f.reason, 200);
  for l in select value from jsonb_array_elements(public.hr_form_lines(f)) loop
    v_body := v_body || E'\n• ' || public.approval_slack_esc(l ->> 'label', 30) || '：' || public.approval_slack_esc(l ->> 'value', 300);
  end loop;
  if f.hq_by is not null then v_trail := '本部確認：' || coalesce((select name from public.users where id = f.hq_by), '-'); end if;
  if f.final_by is not null then v_trail := v_trail || case when v_trail = '' then '' else '　' end || '最終承認：' || coalesce((select name from public.users where id = f.final_by), '-'); end if;
  if p_status = 'rejected' then v_trail := '却下：' || coalesce((select name from public.users where id = f.rejected_by), '-')
      || case when coalesce(btrim(f.reject_reason), '') <> '' then E'\n理由：' || public.approval_slack_esc(f.reject_reason, 200) else '' end; end if;
  if p_status = 'failed' then v_trail := '原因：' || public.approval_slack_esc(f.apply_error, 200); end if;
  v_value := jsonb_build_object('id', f.id)::text;
  v_blocks := jsonb_build_array(jsonb_build_object('type', 'section', 'text', jsonb_build_object('type', 'mrkdwn',
    'text', left(v_icon || ' *' || v_test || v_state || '｜' || v_title || E'*\n' || v_body, 2900))));
  if p_status in ('pending_hq','pending_ceo') then
    v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'actions', 'elements', jsonb_build_array(
      jsonb_build_object('type', 'button', 'style', 'primary', 'action_id', 'approval.hr.approve', 'value', v_value,
        'text', jsonb_build_object('type', 'plain_text', 'text', case when p_status = 'pending_ceo' then '最終承認' when not f.needs_ceo then '承認' else '確認して承認' end),
        'confirm', jsonb_build_object('title', jsonb_build_object('type', 'plain_text', 'text', '承認しますか？'),
          'text', jsonb_build_object('type', 'mrkdwn', 'text', left(v_test || v_title || E'\n' || v_summary, 290)),
          'confirm', jsonb_build_object('type', 'plain_text', 'text', '承認する'), 'deny', jsonb_build_object('type', 'plain_text', 'text', 'やめる'))),
      jsonb_build_object('type', 'button', 'style', 'danger', 'action_id', 'approval.hr.reject', 'value', v_value, 'text', jsonb_build_object('type', 'plain_text', 'text', '却下')),
      jsonb_build_object('type', 'button', 'action_id', 'approval.open', 'value', v_value, 'url', c_portal, 'text', jsonb_build_object('type', 'plain_text', 'text', '詳細確認')))));
  end if;
  if v_trail <> '' then
    v_blocks := v_blocks || jsonb_build_array(jsonb_build_object('type', 'context', 'elements', jsonb_build_array(jsonb_build_object('type', 'mrkdwn', 'text', v_trail))));
  end if;
  v_key := case when f.is_test then 'user:' || f.requested_by else 'hq.jinji' end;
  return jsonb_build_object('channel_key', v_key, 'text', v_icon || ' ' || v_test || v_state || '｜' || v_title || '　' || v_summary, 'blocks', v_blocks);
end $$;

create or replace function public.hr_form_slack_push(r jsonb, p_status text, p_new boolean) returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; v_nid uuid; m jsonb; v_ref uuid := (r ->> 'id')::uuid;
begin
  begin
    select value into v_secret from public.app_secrets where key = 'notify_slack_secret';
    if coalesce(btrim(v_secret), '') = '' then raise warning 'hr_form_slack_push: notify_slack_secret 未設定'; return; end if;
    if p_new then
      v_nid := gen_random_uuid();
      insert into public.hr_change_form_posts(form_id, notification_id) values (v_ref, v_nid)
      on conflict (form_id) do update set notification_id = excluded.notification_id, created_at = now();
    else
      select notification_id into v_nid from public.hr_change_form_posts where form_id = v_ref;
      if v_nid is null then return; end if;
    end if;
    m := public.hr_form_slack_render(r, p_status);
    perform net.http_post(url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', btrim(v_secret)),
      body := jsonb_build_object('action', case when p_new then 'send' else 'update' end, 'notification_id', v_nid,
        'channel_key', m ->> 'channel_key', 'text', m ->> 'text', 'blocks', m -> 'blocks',
        'event', 'hr_change_form', 'source', 'db:hr_change_form', 'ref', jsonb_build_object('table', 'hr_change_forms', 'id', v_ref)),
      timeout_milliseconds := 30000);
  exception when others then
    raise warning 'hr_form_slack_push: %', sqlerrm;
  end;
end $$;

-- 親カードのスレッドに返信（社長へのメンション付きにもできる）
create or replace function public.hr_form_slack_thread(p_id uuid, p_text text, p_mention_ceo boolean) returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; v_ts text; v_sid text; f public.hr_change_forms%rowtype; v_key text;
begin
  begin
    if not public.hr_form_on('slack') then return; end if;
    select * into f from public.hr_change_forms where id = p_id;
    if not found then return; end if;
    select d.slack_ts into v_ts from public.hr_change_form_posts p join public.notification_deliveries d on d.id = p.notification_id where p.form_id = p_id;
    select value into v_secret from public.app_secrets where key = 'notify_slack_secret';
    if v_ts is null or coalesce(btrim(v_secret), '') = '' then return; end if;
    if p_mention_ceo and not f.is_test then
      select us.slack_user_id into v_sid from public.users u join public.user_slack us on us.user_id = u.id where u.role = 'CEO' and u.is_active order by u.created_at limit 1;
    end if;
    v_key := case when f.is_test then 'user:' || f.requested_by else 'hq.jinji' end;
    perform net.http_post(url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', btrim(v_secret)),
      body := jsonb_build_object('action', 'send', 'notification_id', gen_random_uuid(), 'channel_key', v_key, 'thread_ts', v_ts,
        'text', case when v_sid ~ '^[UW][A-Z0-9]{6,}$' then '<@' || v_sid || '> ' else '' end || p_text,
        'event', 'hr_change_form_thread', 'source', 'db:hr_change_form', 'ref', jsonb_build_object('table', 'hr_change_forms', 'id', p_id)),
      timeout_milliseconds := 30000);
  exception when others then
    raise warning 'hr_form_slack_thread: %', sqlerrm;
  end;
end $$;

create or replace function public.hr_form_slack_trg() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_dm text;
begin
  begin
    if tg_op = 'INSERT' then
      if new.status = 'pending_hq' and (public.hr_form_on('slack') or new.is_test) then
        perform public.hr_form_slack_push(to_jsonb(new), 'pending_hq', true);
      end if;
    elsif to_jsonb(new) is distinct from to_jsonb(old) then
      perform public.hr_form_slack_push(to_jsonb(new), new.status, false);
      -- 申請した人へ結果を DM（Slack 連携済みの人だけ・テストは除く）
      if old.status is distinct from new.status and new.status in ('rejected','applied','failed') and not new.is_test and public.hr_form_on('slack')
         and exists (select 1 from public.user_slack where user_id = new.requested_by) then
        v_dm := case new.status when 'rejected' then '❌ 人事変更の申請が却下されました' when 'applied' then '✅ 人事変更の申請が承認され、反映されました' else '⚠️ 人事変更の申請は承認されましたが、反映に失敗しました（本部が対応します）' end
          || E'\n' || coalesce((select name from public.users where id = new.user_id), '-') || '　' || public.hr_form_kind_label(new.kind)
          || case when new.status = 'rejected' then E'\n理由：' || public.approval_slack_esc(new.reject_reason, 200) else '' end;
        perform public.notify_route_send('slack', 'user:' || new.requested_by, v_dm);
      end if;
    end if;
  exception when others then raise warning 'hr_form_slack_trg: %', sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists hr_form_slack on public.hr_change_forms;
create trigger hr_form_slack after insert or update on public.hr_change_forms for each row execute function public.hr_form_slack_trg();

-- ------------------------------------------------------------------ 権限（既定の PUBLIC 実行権限を外して、必要な人にだけ付ける）
do $$
declare fn text;
begin
  foreach fn in array array[
    'hr_form_on(text)','hr_form_role_label(text)','hr_form_kind_label(text)','hr_form_status_label(text)','hr_form_div_label(int)','hr_form_yen(numeric)','hr_form_ymd(date)',
    'hr_form_is_approver(uuid)','hr_form_is_ceo(uuid)','hr_form_can_request(uuid)','hr_form_my_store_ids(uuid)','hr_form_lines(public.hr_change_forms)',
    'hr_form_item_json(public.hr_change_forms,uuid)','hr_form_context()','hr_form_targets()','hr_form_list(text)','hr_form_submit(text,uuid,date,text,jsonb,boolean)',
    'hr_form_cancel(uuid)','hr_form_decide(uuid,text,text)','hr_form_decide_core(uuid,uuid,text,text)','hr_form_slack_decide(uuid,uuid,text,text)',
    'hr_form_pay_label(text)','hr_form_ui_expected(uuid,text)','hr_form_apply_begin(uuid)','hr_form_apply_finish(uuid,boolean,jsonb,text)','hr_form_apply_kick(uuid)','hr_form_apply_retry()',
    'hr_form_slack_render(jsonb,text)','hr_form_slack_push(jsonb,text,boolean)','hr_form_slack_thread(uuid,text,boolean)','hr_form_slack_trg()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
  end loop;
end $$;
grant execute on function public.hr_form_context() to authenticated;
grant execute on function public.hr_form_targets() to authenticated;
grant execute on function public.hr_form_list(text) to authenticated;
grant execute on function public.hr_form_submit(text,uuid,date,text,jsonb,boolean) to authenticated;
grant execute on function public.hr_form_cancel(uuid) to authenticated;
grant execute on function public.hr_form_decide(uuid,text,text) to authenticated;
grant execute on function public.hr_form_slack_decide(uuid,uuid,text,text) to service_role;
grant execute on function public.hr_form_apply_begin(uuid) to service_role;
grant execute on function public.hr_form_apply_finish(uuid,boolean,jsonb,text) to service_role;
grant execute on function public.hr_form_apply_kick(uuid) to service_role;

-- 反映が止まったものを 10 分おきにやり直す
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'hr-form-apply-retry';
    perform cron.schedule('hr-form-apply-retry', '*/10 * * * *', 'select public.hr_form_apply_retry()');
  end if;
end $$;

commit;
