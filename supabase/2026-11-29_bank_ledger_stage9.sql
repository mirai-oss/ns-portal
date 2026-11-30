-- 銀行入金明細の正本（Supabase）— 段階9: 固定紐付けの口座を期間履歴へ移す／境界日数の保存設定／期間訂正の影響一覧と承認つき再分類
-- 作成: 2026-11-29　状態: **下書き（未適用）**。本番への適用は、SQL の中身と検証結果を報告して、承認を受けてから。
-- 前提: 段階1〜8 が適用済み。段階1〜8のファイルは編集しない（変更はこの新しいファイルで）。
--
-- 【この SQL がやること】
--   1. bank_account_to_periods(p_account, p_store, p_from, p_reason)
--      口座に直接付いた店舗（bank_accounts.store_id）を外し、同じ店舗を「期間（開始日＝p_from・終了日なし）」として足す。1 トランザクション。
--      すでに店舗が付いている過去の明細（bank_transactions の store_id・corporation_id）は 1 件も変えない（明細には触らない）。
--      口座の履歴（bank_assignment_history・kind=account・action=reassign・after_values.to_periods=true）と、期間の履歴（bank_period_add の add）に残る。
--   2. 境界日数の保存設定: 表 bank_ledger_settings（キーは period_boundary_days だけ・初期値 7）と、追記専用の履歴 bank_ledger_settings_history。
--      読み取り bank_period_boundary_days()／変更 bank_period_boundary_days_set(p_days, p_reason)（全法人の管理者で書き込み権限のある人だけ・理由必須・変更前後を履歴に残す）。
--      bank_period_preview / bank_period_apply / bank_period_apply_all は、境界日数の引数が null（または省略）のとき、保存設定を使う。
--      数字を指定した呼び出しは、段階8と同じ動き。保存設定の初期値は 7 なので、適用しただけでは、省略した呼び出しの動きも変わらない。
--   3. 期間を訂正したときの影響一覧と、承認つき再分類
--      bank_period_impact(p_period): その期間で店舗を付けた明細のうち、訂正のあと期間の外になったもの（訂正後に付くべき店舗・法人つき。法人別の閲覧権限を守る。口座番号は出さない）。
--      bank_period_reclassify(p_period, p_tx_ids, p_confirmed_count, p_reason): 影響一覧の中から指定した明細だけを付け替える。
--        未確定（open）・未訂正の明細だけ。指定した件数（確認済みの件数）と、付け替えられる件数が一致しないときは、何も変えずに止まる。
--        変更前後・確認済みの件数・まとめの ID・理由・変更者・日時を bank_assignment_history（action=reassign）と明細の履歴（bank_transaction_events）に残す。全件の自動実行は作らない。
-- 【この SQL がやらないこと】明細・口座・期間の書き換え（関数を呼ぶまで何も動かない）、自動実行の登録、取込・照合・集計の関数の変更、権限（RLS）の変更、画面・GAS の変更。
-- 【既存への影響】表 2 つ・関数 5 つを足し、段階8の関数 3 つ（bank_period_preview・bank_period_apply・bank_period_apply_all）を、同じ引数の形のまま置き換える
--   （変わるのは「境界日数の引数の既定値が 7 → null（＝保存設定。初期値 7）」と、本体の 1 行だけ）。ほかの既存の関数・表・ポリシーは変えない。
-- 【ロールバック】2026-11-29_bank_ledger_stage9_ROLLBACK.sql（境界日数の設定を一度でも変えていると、何も消さずに止まる。期間・紐付けの記録は段階8の表にあり、戻しても消えない）。
-- 【再実行】何度流しても、データ・設定を変えない。

-- =====================================================================
-- 2. 境界日数の保存設定
-- =====================================================================
create table if not exists public.bank_ledger_settings (
  key              text primary key check (key in ('period_boundary_days')),
  value_int        integer not null check (value_int between 0 and 60),
  reason           text not null check (btrim(reason) <> ''),
  updated_by       uuid,
  updated_by_label text,
  updated_at       timestamptz not null default now()
);
create table if not exists public.bank_ledger_settings_history (
  id           uuid primary key default gen_random_uuid(),
  key          text not null,
  before_value integer,
  after_value  integer not null,
  reason       text not null check (btrim(reason) <> ''),
  actor_id     uuid,
  actor_label  text,
  created_at   timestamptz not null default now()
);
-- 設定と履歴は、専用の関数（app.bank_setting_fn=on）を通らない変更はできない。設定は削除できない。履歴は追記専用
create or replace function public.bank_ledger_settings_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception '銀行台帳の設定は削除できません'; end if;
  if coalesce(current_setting('app.bank_setting_fn', true), '') <> 'on' then
    raise exception '銀行台帳の設定は、専用の関数（bank_period_boundary_days_set）だけで変更できます';
  end if;
  if tg_op = 'UPDATE' and new.key is distinct from old.key then raise exception '設定のキーは変更できません'; end if;
  new.updated_at := now();
  return new;
end $$;
revoke all on function public.bank_ledger_settings_guard() from public, anon, authenticated;
drop trigger if exists bank_ledger_settings_guard_trg on public.bank_ledger_settings;
create trigger bank_ledger_settings_guard_trg before insert or update or delete on public.bank_ledger_settings for each row execute function public.bank_ledger_settings_guard();
create or replace function public.bank_ledger_settings_hist_guard() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('app.bank_setting_fn', true), '') <> 'on' then
    raise exception '設定の変更履歴は、専用の関数（bank_period_boundary_days_set）だけが書き込めます';
  end if;
  return new;
end $$;
revoke all on function public.bank_ledger_settings_hist_guard() from public, anon, authenticated;
drop trigger if exists bank_ledger_settings_hist_guard_trg on public.bank_ledger_settings_history;
create trigger bank_ledger_settings_hist_guard_trg before insert on public.bank_ledger_settings_history for each row execute function public.bank_ledger_settings_hist_guard();
drop trigger if exists bank_ledger_settings_hist_append_only on public.bank_ledger_settings_history;
create trigger bank_ledger_settings_hist_append_only before update or delete on public.bank_ledger_settings_history for each row execute function public.bank_append_only();
create index if not exists bank_ledger_settings_hist_idx on public.bank_ledger_settings_history (key, created_at desc);
-- 初期値（7 日＝段階8の既定と同じ）。すでにあれば触らない
do $$ begin
  if not exists (select 1 from public.bank_ledger_settings where key = 'period_boundary_days') then
    perform set_config('app.bank_setting_fn', 'on', true);
    insert into public.bank_ledger_settings (key, value_int, reason, updated_by_label) values ('period_boundary_days', 7, '初期値（段階9。段階8の既定と同じ 7 日）', 'system:stage9');
    insert into public.bank_ledger_settings_history (key, before_value, after_value, reason, actor_label) values ('period_boundary_days', null, 7, '初期値（段階9。段階8の既定と同じ 7 日）', 'system:stage9');
    perform set_config('app.bank_setting_fn', '', true);
  end if;
end $$;
alter table public.bank_ledger_settings enable row level security;
alter table public.bank_ledger_settings_history enable row level security;
drop policy if exists bank_ledger_settings_read on public.bank_ledger_settings;
create policy bank_ledger_settings_read on public.bank_ledger_settings for select to authenticated using (public.bank_ledger_admin());
drop policy if exists bank_ledger_settings_hist_read on public.bank_ledger_settings_history;
create policy bank_ledger_settings_hist_read on public.bank_ledger_settings_history for select to authenticated using (public.bank_ledger_admin());
revoke all on public.bank_ledger_settings, public.bank_ledger_settings_history from anon, authenticated;
grant select on public.bank_ledger_settings, public.bank_ledger_settings_history to authenticated;

-- 保存されている境界日数（設定が無ければ 7）
create or replace function public.bank_period_boundary_days()
returns integer language sql stable security definer set search_path to 'public' as $$
  select coalesce((select value_int from public.bank_ledger_settings where key = 'period_boundary_days'), 7)
$$;
revoke all on function public.bank_period_boundary_days() from public, anon;
grant execute on function public.bank_period_boundary_days() to authenticated, service_role;

-- 境界日数の変更（全法人に効く設定なので、全法人の管理者で、閲覧専用でない人だけ。理由必須。変更前後を履歴に残す）
create or replace function public.bank_period_boundary_days_set(p_days integer, p_reason text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_old integer; v_name text;
begin
  if not (public.bank_global_admin() and public.bank_write_ok()) then raise exception '権限がありません（境界日数は全法人に効くため、全法人の管理者（閲覧専用を除く）だけが変更できます）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if p_days is null or p_days < 0 or p_days > 60 then raise exception '境界の日数は 0〜60 で指定してください'; end if;
  select value_int into v_old from public.bank_ledger_settings where key = 'period_boundary_days' for update;
  if v_old is not distinct from p_days then raise exception '変更がありません（いまの値も % 日です）', p_days; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  perform set_config('app.bank_setting_fn', 'on', true);
  insert into public.bank_ledger_settings (key, value_int, reason, updated_by, updated_by_label) values ('period_boundary_days', p_days, btrim(p_reason), auth.uid(), coalesce(v_name, 'user'))
    on conflict (key) do update set value_int = excluded.value_int, reason = excluded.reason, updated_by = excluded.updated_by, updated_by_label = excluded.updated_by_label;
  insert into public.bank_ledger_settings_history (key, before_value, after_value, reason, actor_id, actor_label)
    values ('period_boundary_days', v_old, p_days, btrim(p_reason), auth.uid(), coalesce(v_name, 'user'));
  perform set_config('app.bank_setting_fn', '', true);
  return jsonb_build_object('ok', true, 'key', 'period_boundary_days', 'before', v_old, 'after', p_days, 'transactions_changed', 0);
end $$;
revoke all on function public.bank_period_boundary_days_set(integer, text) from public, anon;
grant execute on function public.bank_period_boundary_days_set(integer, text) to authenticated, service_role;

-- 段階8の 3 つの関数: 引数の形は同じ。境界日数の既定値を null（＝保存設定）にし、本体の最初で保存設定に置き換えるだけ（残りは段階8と同じ）
create or replace function public.bank_period_preview(p_account uuid, p_boundary_days integer default null)
returns table (transaction_id uuid, txn_date date, description text, deposit_amount bigint, withdrawal_amount bigint, counts_as_sales_deposit boolean,
               candidate_period_id uuid, candidate_store_id uuid, candidate_sales_corporation_id uuid, is_boundary boolean, boundary_kind text, applied_by_default boolean)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_corp uuid;
begin
  p_boundary_days := coalesce(p_boundary_days, public.bank_period_boundary_days());   -- 【段階9】null（省略）は保存設定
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

create or replace function public.bank_period_apply(p_account uuid, p_reason text, p_include_boundary boolean default false, p_boundary_days integer default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_corp uuid;
begin
  p_boundary_days := coalesce(p_boundary_days, public.bank_period_boundary_days());   -- 【段階9】null（省略）は保存設定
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

create or replace function public.bank_period_apply_all(p_reason text, p_boundary_days integer default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare a record; r jsonb; v_list jsonb := '[]'::jsonb; v_n int := 0; v_b int := 0; v_np int := 0; v_acc int := 0;
begin
  p_boundary_days := coalesce(p_boundary_days, public.bank_period_boundary_days());   -- 【段階9】null（省略）は保存設定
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

-- =====================================================================
-- 1. 固定紐付けの口座を、期間履歴へ移す
--   口座の店舗（bank_accounts.store_id）を外し（store_status=unassigned）、同じ店舗の期間（p_from〜終了日なし）を bank_period_add で足す。
--   明細には触らない: すでに店舗が付いている過去の明細はそのまま（これからの取込は店舗未確定で入り、bank_period_apply / apply_all で期間から付く）。
--   p_store は、いま口座に付いている店舗と同じでなければならない（取り違え防止）。複数店舗で共有する口座・期間がすでにある口座・店舗の無い口座は拒否。
--   取り消し: 口座の履歴を bank_assignment_revert で戻すことはできない（期間のある口座は口座に店舗を付けられないため、段階8の守りで止まる）。
--   戻すときは、期間を終了日で閉じ、明細を取引単位で付ける（段階8の手順）。
-- =====================================================================
create or replace function public.bank_account_to_periods(p_account uuid, p_store uuid, p_from date, p_reason text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_acct public.bank_accounts%rowtype; v_name text; v_hist uuid; r jsonb; v_pid uuid; v_corp uuid; v_open int; v_kept int;
begin
  if not (public.bank_ledger_admin() and public.bank_write_ok()) then raise exception '権限がありません（閲覧専用の権限では、紐付けの変更はできません）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if p_from is null then raise exception '適用開始日が必要です'; end if;
  select * into v_acct from public.bank_accounts where id = p_account for update;
  if not found then raise exception '口座が見つかりません'; end if;
  if not public.bank_corp_ok(v_acct.corporation_id) then raise exception '権限がありません（この口座の法人を見る権限がありません）'; end if;
  if v_acct.usage_mode = 'multi' then raise exception '複数店舗で共有する口座は、期間では管理できません（取引単位で紐付けます）'; end if;
  if v_acct.store_id is null then raise exception 'この口座には店舗が直接付いていません（期間は bank_period_add で足します）'; end if;
  if p_store is distinct from v_acct.store_id then raise exception '指定した店舗が、いま口座に付いている店舗と違います（取り違え防止のため止めました）'; end if;
  if exists (select 1 from public.bank_account_store_periods where bank_account_id = p_account) then raise exception 'この口座には、すでに期間があります'; end if;
  v_corp := public.store_corporation_on(p_store, p_from);
  if not public.bank_corp_ok(v_corp) then raise exception '権限がありません（紐付け先の店舗の運営法人を見る権限がありません）'; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  select count(*) into v_kept from public.bank_transactions where bank_account_id = p_account and store_id is not null;
  -- 口座の店舗を外す（明細は動かさない）
  update public.bank_accounts set store_id = null, store_status = 'unassigned', updated_at = now() where id = p_account;
  -- 期間を足す（段階8の関数。権限・理由・重なり・履歴は、そちらの守りがそのまま効く）
  r := public.bank_period_add(p_account, p_store, p_from, null, p_reason);
  v_pid := (r ->> 'period_id')::uuid;
  insert into public.bank_assignment_history (kind, action, account_id, before_values, after_values, reason, actor_id, actor_label)
    values ('account', 'reassign', p_account,
            jsonb_build_object('store_id', v_acct.store_id, 'corporation_id', v_acct.corporation_id, 'store_status', v_acct.store_status),
            jsonb_build_object('store_id', null, 'corporation_id', v_acct.corporation_id, 'store_status', 'unassigned', 'to_periods', true, 'period_id', v_pid, 'valid_from', p_from, 'period_store_id', p_store),
            btrim(p_reason), auth.uid(), coalesce(v_name, 'user')) returning id into v_hist;
  -- 店舗未確定・未確定（open）・未訂正で、期間に入る過去の明細（このあと apply で付く候補になる件数。ここでは付けない）
  select count(*) into v_open from public.bank_transactions where bank_account_id = p_account and store_id is null and confirm_status = 'open' and not is_adjusted and txn_date >= p_from;
  return jsonb_build_object('ok', true, 'account_id', p_account, 'period_id', v_pid, 'history_id', v_hist, 'sales_corporation_id', v_corp,
                            'transactions_changed', 0, 'transactions_with_store_kept', v_kept, 'unassigned_open_in_period_not_applied', v_open);
end $$;
revoke all on function public.bank_account_to_periods(uuid, uuid, date, text) from public, anon;
grant execute on function public.bank_account_to_periods(uuid, uuid, date, text) to authenticated, service_role;

-- =====================================================================
-- 3. 期間の訂正の影響（内部関数。誰にも直接は呼ばせない）
--   対象: この期間で店舗を付けた（bank_assignment_history の after_values.period_id がこの期間・取り消されていない）明細のうち、
--         いまも同じ店舗が付いていて、日付が期間の外になったもの。
--   訂正後に付くべき店舗: 同じ口座の、日付を含むほかの期間の店舗（無ければ店舗未確定）。法人は、その日に有効な店舗の運営法人（無ければ紐付け前の法人）。
-- =====================================================================
create or replace function public.bank_period_impact_core(p_period uuid, p_days integer)
returns table (transaction_id uuid, history_id uuid, txn_date date, description text, deposit_amount bigint, withdrawal_amount bigint,
               confirm_status text, is_adjusted boolean, current_store_id uuid, current_corporation_id uuid,
               expected_period_id uuid, expected_store_id uuid, expected_corporation_id uuid, expected_is_boundary boolean, reclassifiable boolean, not_reclassifiable_reason text)
language sql stable security definer set search_path to 'public' as $$
  with p as (select * from public.bank_account_store_periods where id = p_period),
  -- この期間で付けた紐付け（取り消していないもの）。同じ明細に複数あれば、最新の 1 件
  h as (select distinct on (h0.transaction_id) h0.*
          from public.bank_assignment_history h0 join p on h0.account_id = p.bank_account_id
         where h0.kind = 'transaction' and h0.action in ('assign', 'reassign') and h0.after_values ->> 'period_id' = p.id::text
           and not exists (select 1 from public.bank_assignment_history r where r.reverts_id = h0.id)
         order by h0.transaction_id, h0.created_at desc, h0.id desc)
  select t.id, h.id, t.txn_date, t.description, t.deposit_amount, t.withdrawal_amount, t.confirm_status, t.is_adjusted, t.store_id, t.corporation_id,
         q.id, q.store_id,
         case when q.id is not null then coalesce(public.store_corporation_on(q.store_id, t.txn_date), t.corporation_id)
              else coalesce(nullif(h.before_values ->> 'corporation_id', '')::uuid, t.corporation_id) end,
         case when q.id is not null then (abs(t.txn_date - q.valid_from) <= p_days or (q.valid_to is not null and abs(t.txn_date - q.valid_to) <= p_days)) end,
         (t.confirm_status = 'open' and not t.is_adjusted),
         case when t.confirm_status <> 'open' then 'confirmed' when t.is_adjusted then 'adjusted' end
    from p join h on true
    join public.bank_transactions t on t.id = h.transaction_id
    left join lateral (select q0.* from public.bank_account_store_periods q0
                        where q0.bank_account_id = p.bank_account_id and q0.id <> p.id and q0.valid_from <= t.txn_date and coalesce(q0.valid_to, date '9999-12-31') >= t.txn_date
                        order by q0.valid_from limit 1) q on true
   where t.store_id is not distinct from nullif(h.after_values ->> 'store_id', '')::uuid
     and t.store_id = p.store_id
     and (t.txn_date < p.valid_from or (p.valid_to is not null and t.txn_date > p.valid_to))
     -- すでにこの期間から再分類した明細（取り消していないもの）は、もう出さない
     and not exists (select 1 from public.bank_assignment_history n where n.kind = 'transaction' and n.transaction_id = t.id
                       and n.after_values ->> 'reclassified_from_period' = p.id::text
                       and not exists (select 1 from public.bank_assignment_history r2 where r2.reverts_id = n.id))
   order by t.txn_date, t.created_at, t.id
$$;
revoke all on function public.bank_period_impact_core(uuid, integer) from public, anon, authenticated, service_role;

-- 影響一覧（読み取り。法人別: 期間の法人を見られる管理者が、見てよい法人の明細だけ。口座番号・残高は出さない）
create or replace function public.bank_period_impact(p_period uuid)
returns table (transaction_id uuid, txn_date date, description text, deposit_amount bigint, withdrawal_amount bigint, confirm_status text, is_adjusted boolean,
               current_store_id uuid, current_store_name text, current_corporation_id uuid,
               expected_period_id uuid, expected_store_id uuid, expected_store_name text, expected_corporation_id uuid, expected_is_boundary boolean,
               reclassifiable boolean, not_reclassifiable_reason text)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_p public.bank_account_store_periods%rowtype;
begin
  if not public.bank_ledger_admin() then raise exception '権限がありません'; end if;
  select * into v_p from public.bank_account_store_periods where id = p_period;
  if not found then raise exception '期間が見つかりません'; end if;
  if not (public.bank_corp_ok(v_p.owner_corporation_id) or public.bank_corp_ok(v_p.sales_corporation_id)) then raise exception '権限がありません（この期間の法人を見る権限がありません）'; end if;
  return query
    select c.transaction_id, c.txn_date, c.description, c.deposit_amount, c.withdrawal_amount, c.confirm_status, c.is_adjusted,
           c.current_store_id, s1.name, c.current_corporation_id, c.expected_period_id, c.expected_store_id, s2.name, c.expected_corporation_id, c.expected_is_boundary,
           c.reclassifiable and (c.expected_corporation_id is null or public.bank_corp_ok(c.expected_corporation_id)),
           coalesce(c.not_reclassifiable_reason, case when c.expected_corporation_id is not null and not public.bank_corp_ok(c.expected_corporation_id) then 'no_permission_expected_corporation' end)
      from public.bank_period_impact_core(p_period, public.bank_period_boundary_days()) c
      left join public.stores s1 on s1.id = c.current_store_id
      left join public.stores s2 on s2.id = c.expected_store_id
     where public.bank_corp_ok(c.current_corporation_id);
end $$;
revoke all on function public.bank_period_impact(uuid) from public, anon;
grant execute on function public.bank_period_impact(uuid) to authenticated, service_role;

-- 承認つき再分類（影響一覧の中から、指定した明細だけ）。
--   p_confirmed_count: 画面で確認した件数。指定した明細の数・付け替えられる明細の数と 1 つでも違えば、何も変えずに止まる。
--   影響一覧に無い明細・確定済み・訂正済み・権限の無い法人の明細が 1 件でも入っていれば、何も変えずに止まる（全件を一度に動かす自動実行は作らない）。
--   取り消しは、既存の bank_assignment_revert で 1 件ずつ（再分類の履歴を指定）。
create or replace function public.bank_period_reclassify(p_period uuid, p_tx_ids uuid[], p_confirmed_count integer, p_reason text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_p public.bank_account_store_periods%rowtype; v_name text; v_ids uuid[]; v_n int; v_ok int; v_batch uuid := gen_random_uuid(); v_done int := 0;
begin
  if not (public.bank_ledger_admin() and public.bank_write_ok()) then raise exception '権限がありません（閲覧専用の権限では、再分類はできません）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  select array_agg(distinct x) into v_ids from unnest(p_tx_ids) x where x is not null;
  v_n := coalesce(array_length(v_ids, 1), 0);
  if v_n = 0 then raise exception '対象が空です'; end if;
  if v_n > 500 then raise exception '一度に再分類できるのは 500 件までです'; end if;
  if p_confirmed_count is null or p_confirmed_count <> v_n then raise exception '確認済みの件数（%）と、指定した明細の数（%）が違います', p_confirmed_count, v_n; end if;
  select * into v_p from public.bank_account_store_periods where id = p_period for update;
  if not found then raise exception '期間が見つかりません'; end if;
  if not (public.bank_corp_ok(v_p.owner_corporation_id) and public.bank_corp_ok(v_p.sales_corporation_id)) then raise exception '権限がありません（この期間の法人を見る権限がありません）'; end if;
  perform 1 from public.bank_transactions where id = any (v_ids) order by id for update;
  drop table if exists _b9_r;
  create temporary table _b9_r on commit drop as
    select c.* from public.bank_period_impact_core(p_period, public.bank_period_boundary_days()) c where c.transaction_id = any (v_ids);
  if (select count(*) from _b9_r) <> v_n then raise exception '影響一覧に無い明細が含まれています（% 件中 % 件だけが一覧にあります）', v_n, (select count(*) from _b9_r); end if;
  if exists (select 1 from _b9_r where not reclassifiable) then raise exception '確定済み・訂正済みの明細は再分類できません（訂正の手続きを使ってください）'; end if;
  if exists (select 1 from _b9_r where not public.bank_corp_ok(current_corporation_id) or (expected_corporation_id is not null and not public.bank_corp_ok(expected_corporation_id))) then
    raise exception '権限がありません（明細または付け替え先の法人を見る権限がありません）';
  end if;
  select count(*) into v_ok from _b9_r;
  if v_ok <> p_confirmed_count then raise exception '確認済みの件数と、再分類できる件数が違います'; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  perform set_config('app.bank_reason', btrim(p_reason), true); perform set_config('app.bank_actor', coalesce(v_name, 'user'), true);
  insert into public.bank_assignment_history (kind, action, account_id, transaction_id, before_values, after_values, reason, actor_id, actor_label)
    select 'transaction', 'reassign', v_p.bank_account_id, r.transaction_id,
           jsonb_build_object('store_id', r.current_store_id, 'corporation_id', r.current_corporation_id, 'period_id', p_period),
           jsonb_build_object('store_id', r.expected_store_id, 'corporation_id', r.expected_corporation_id, 'period_id', r.expected_period_id,
                              'reclassified_from_period', p_period, 'reclassify_batch', v_batch, 'confirmed_count', p_confirmed_count),
           btrim(p_reason), auth.uid(), coalesce(v_name, 'user')
      from _b9_r r;
  update public.bank_transactions t set store_id = r.expected_store_id, corporation_id = r.expected_corporation_id from _b9_r r where t.id = r.transaction_id;
  get diagnostics v_done = row_count;
  perform set_config('app.bank_reason', '', true); perform set_config('app.bank_actor', '', true);
  return jsonb_build_object('ok', true, 'period_id', p_period, 'reclassify_batch', v_batch, 'confirmed_count', p_confirmed_count, 'reclassified', v_done,
                            'to_other_period', (select count(*) from _b9_r where expected_period_id is not null), 'to_unassigned', (select count(*) from _b9_r where expected_period_id is null));
end $$;
revoke all on function public.bank_period_reclassify(uuid, uuid[], integer, text) from public, anon;
grant execute on function public.bank_period_reclassify(uuid, uuid[], integer, text) to authenticated, service_role;
