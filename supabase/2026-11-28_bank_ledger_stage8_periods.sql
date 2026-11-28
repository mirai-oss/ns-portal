-- 銀行入金明細の正本（Supabase）— 段階8: 銀行口座と店舗の紐付けの期間履歴／旧入金DBの行と銀行の明細の二重計上の解消
-- 作成: 2026-11-28　状態: **下書き（未適用）**。本番への適用は、SQL の中身と検証結果を報告して、承認を受けてから。
-- 前提: 段階1〜7 が適用済み。段階1〜7のファイルは編集しない（変更はこの新しいファイルで）。
--
-- 【この SQL がやること】
--   A. 銀行口座と店舗の紐付けの期間履歴（社長指示）
--      ・新しい表 bank_account_store_periods（口座ID・店舗ID・口座所有法人・売上帰属法人・適用開始日・適用終了日・理由・変更者・変更日時）と、
--        追記専用の履歴 bank_account_store_period_history（変更前後・実行者・理由・日時）。
--      ・同じ口座の期間の重なりはトリガーで禁止。削除不可。期間の変更は専用の関数（理由必須）だけ。
--      ・関数: bank_period_add / bank_period_end / bank_period_correct / bank_period_list / bank_period_history / bank_period_preview / bank_period_apply / bank_period_apply_all。
--      ・入金日だけで帰属店舗を決めない: 期間は「候補」。期間の開始日・終了日の前後（境界）・期間の隙間・期間外の明細には、自動では店舗を付けない
--        （bank_period_preview で境界フラグを確認し、既存の bank_tx_assign_store で 1 件ずつ決める）。
--      ・期間のある口座に、口座ぜんぶを一括で店舗に付ける既存の bank_account_assign_store は使えなくなる（誤って過去を一括計上しない）。
--      ・売上入金の分類（counts_as_sales_deposit）・銀行原本・摘要・金額は一切変えない。変わるのは明細の店舗と帰属法人だけ（履歴 bank_assignment_history に残る）。
--      ・過去の明細を自動で再分類しない・削除しない。期間を足しただけでは、どの明細も動かない（apply を呼んだときだけ、未確定・未訂正・店舗未確定の明細に付く）。
--   B. 旧入金DBの行と、あとから取り込んだ銀行明細の二重計上の解消
--      ・原因: 旧行を legacy_pending として移行した店舗の口座を、移行のあとに初めて取り込んだため、同じ入金が「旧行」と「銀行の行」の 2 件になる。
--        bank_legacy_plan は「まだ結ばれていない旧行」だけを対応づけ対象にするので、移行済みの旧行は、あとから来た銀行の行と結ばれない。
--      ・match_status に superseded（旧行が銀行の行に置き換えられた＝集計に入れない）を足す。新しい表 bank_legacy_supersede（追記専用）。
--      ・サービスロール専用の bank_legacy_supersede_run: 同じ店舗・同じ日付・同じ金額で、旧行と銀行の行が同数のグループだけ、順番に 1 対 1 で対応づけて
--        旧行を superseded にする。件数が合わないグループは何もせず、一覧で返す（人が確認）。何度流しても同じ。原本の事実・金額・日付は変えない。
--      ・bank_deposit_daily（段階6の定義）に「superseded を除く」を足し、bank_legacy_plan（段階4の定義）に「置き換えに使われた銀行の行を、銀行のみの差異にしない」を足す。
--      ・bank_tx_guard（段階1の定義）に superseded の遷移の守りを足す。bank_reconcile_run・bank_reconcile_report は変更しない。
-- 【この SQL がやらないこと】既存の明細・口座の書き換え、店舗・法人の自動紐付け、画面・GAS・BigQuery・旧シートの変更、取込関数の変更、自動実行の登録。
-- 【既存への影響】表 3 つ・関数を足し、既存の 3 つの関数（bank_tx_guard・bank_deposit_daily・bank_legacy_plan）を置き換える（足したのは上の 1 行ずつで、
--   superseded の行が 1 件も無い状態では戻り値・動作は変わらない）。bank_transactions.match_status と bank_transaction_events.event_kind の check 制約を、値を 1 つ足した形に付け替える。
-- 【ロールバック】2026-11-28_bank_ledger_stage8_periods_ROLLBACK.sql（期間・履歴・置き換えの記録・superseded の行が 1 件でもあると、何も消さずに止まる）。
-- 【再実行】何度流しても、データ・設定を変えない。

-- =====================================================================
-- B-1. superseded（置き換え済み）の追加: 値を 1 つ足した check に付け替える（既存の行は変えない）
-- =====================================================================
do $$
declare c record;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.bank_transactions'::regclass and contype = 'c' and conname <> 'bank_tx_match_status_check'
              and pg_get_constraintdef(oid) like '%legacy_pending%' and pg_get_constraintdef(oid) like '%held%' and pg_get_constraintdef(oid) like '%verified%'
              and pg_get_constraintdef(oid) not like '%hold_reason%' loop
    execute format('alter table public.bank_transactions drop constraint %I', c.conname);
  end loop;
  if not exists (select 1 from pg_constraint where conrelid = 'public.bank_transactions'::regclass and conname = 'bank_tx_match_status_check') then
    alter table public.bank_transactions add constraint bank_tx_match_status_check
      check (match_status in ('new', 'legacy_pending', 'verified', 'held', 'superseded'));
  end if;
  for c in select conname from pg_constraint
            where conrelid = 'public.bank_transaction_events'::regclass and contype = 'c' and conname <> 'bank_tx_events_kind_check'
              and pg_get_constraintdef(oid) like '%adopt_legacy%' loop
    execute format('alter table public.bank_transaction_events drop constraint %I', c.conname);
  end loop;
  if not exists (select 1 from pg_constraint where conrelid = 'public.bank_transaction_events'::regclass and conname = 'bank_tx_events_kind_check') then
    alter table public.bank_transaction_events add constraint bank_tx_events_kind_check
      check (event_kind in ('update', 'correct', 'adopt_legacy', 'hold', 'release', 'confirm', 'unconfirm', 'assign_store', 'supersede'));
  end if;
end $$;

-- B-2. 置き換えの記録（追記専用。旧行・銀行の行・根拠・理由・日時。それぞれ 1 回だけ使える）
create table if not exists public.bank_legacy_supersede (
  id            uuid primary key default gen_random_uuid(),
  legacy_tx_id  uuid not null references public.bank_transactions (id),
  bank_tx_id    uuid not null references public.bank_transactions (id),
  store_id      uuid not null references public.stores (id),
  corporation_id uuid references public.corporations (id),
  txn_date      date not null,
  amount        bigint not null,
  basis         text not null default 'count_match' check (basis in ('count_match')),
  reason        text not null check (btrim(reason) <> ''),
  actor_label   text,
  created_at    timestamptz not null default now(),
  constraint bank_legacy_supersede_legacy_uniq unique (legacy_tx_id),
  constraint bank_legacy_supersede_bank_uniq unique (bank_tx_id),
  constraint bank_legacy_supersede_distinct check (legacy_tx_id <> bank_tx_id)
);
alter table public.bank_legacy_supersede enable row level security;
drop policy if exists bank_legacy_supersede_read on public.bank_legacy_supersede;
create policy bank_legacy_supersede_read on public.bank_legacy_supersede for select to authenticated using (public.bank_ledger_admin() and public.bank_corp_ok(corporation_id));
revoke all on public.bank_legacy_supersede from anon, authenticated;
grant select on public.bank_legacy_supersede to authenticated;
drop trigger if exists bank_legacy_supersede_append_only on public.bank_legacy_supersede;
create trigger bank_legacy_supersede_append_only before update or delete on public.bank_legacy_supersede for each row execute function public.bank_append_only();
-- 入れる時点で、旧行・銀行の行・店舗・日付・金額が条件どおりであることを確かめる（関数以外の経路でも、でたらめな対応は作れない）
create or replace function public.bank_legacy_supersede_check() returns trigger language plpgsql as $$
declare l public.bank_transactions%rowtype; b public.bank_transactions%rowtype;
begin
  select * into l from public.bank_transactions where id = new.legacy_tx_id;
  select * into b from public.bank_transactions where id = new.bank_tx_id;
  if l.id is null or b.id is null then raise exception '対応する明細が見つかりません'; end if;
  if not (l.source_kind = 'legacy_sheet' and l.match_status = 'legacy_pending' and l.counts_as_sales_deposit and l.tx_kind <> 'adjustment') then
    raise exception '置き換えられるのは、照合待ち（legacy_pending）の旧シートの売上入金の行だけです';
  end if;
  if not (b.source_kind in ('playwright', 'manual_csv') and b.match_status = 'verified' and b.counts_as_sales_deposit and b.tx_kind <> 'adjustment') then
    raise exception '置き換え先は、照合済み（verified）の銀行 CSV の売上入金の行だけです';
  end if;
  if l.store_id is null or l.store_id is distinct from b.store_id or l.txn_date is distinct from b.txn_date or l.deposit_amount is distinct from b.deposit_amount
     or new.store_id is distinct from l.store_id or new.txn_date is distinct from l.txn_date or new.amount is distinct from l.deposit_amount then
    raise exception '店舗・日付・金額が一致しない行は、置き換えられません';
  end if;
  if exists (select 1 from public.bank_legacy_links k where k.kind = 'paired' and k.transaction_id = b.id) then
    raise exception 'この銀行の行は、すでに旧行と対応づけ済みです';
  end if;
  return new;
end $$;
revoke all on function public.bank_legacy_supersede_check() from public, anon, authenticated;
drop trigger if exists bank_legacy_supersede_check_trg on public.bank_legacy_supersede;
create trigger bank_legacy_supersede_check_trg before insert on public.bank_legacy_supersede for each row execute function public.bank_legacy_supersede_check();

-- 明細を新しく作るときに、いきなり superseded では作れない
create or replace function public.bank_tx_insert_guard() returns trigger language plpgsql as $$
begin
  if new.match_status = 'superseded' then raise exception '置き換え済み（superseded）の明細は、新しく作れません'; end if;
  return new;
end $$;
revoke all on function public.bank_tx_insert_guard() from public, anon, authenticated;
drop trigger if exists bank_tx_insert_guard_trg on public.bank_transactions;
create trigger bank_tx_insert_guard_trg before insert on public.bank_transactions for each row execute function public.bank_tx_insert_guard();

-- =====================================================================
-- B-3. 守り（bank_tx_guard。段階1の定義に、superseded の遷移の守りを足しただけ）
--   ・superseded にできるのは、照合待ち（legacy_pending）の旧シートの行だけ。専用の関数（app.bank_supersede=on）を通ったときだけ。
--   ・superseded になった行は、そのあと何も変えられない。確定済みの旧行も、legacy_pending → superseded は許す（verified への移行と同じ扱い）。
--   ・履歴（bank_transaction_events）には event_kind = 'supersede' で残る。原本の事実（日付・摘要・入出金額）は、いつもどおり変えられない。
-- =====================================================================
create or replace function public.bank_tx_guard()
returns trigger language plpgsql as $$
declare
  v_corr boolean := coalesce(current_setting('app.bank_correction', true), '') = 'on';
  v_before jsonb := '{}'::jsonb; v_after jsonb := '{}'::jsonb; v_kind text;
  v_tracked text[] := array['bank_account_id','corporation_id','store_id','txn_time','balance','dedupe_key','import_file_id','identity_basis',
                            'adj_txn_date','adj_description','adj_deposit_amount','adj_withdrawal_amount',
                            'tx_kind','counts_as_sales_deposit','confirm_status','match_status','hold_reason','source_kind'];
  v_confirmed_protected text[] := array['corporation_id','store_id','adj_txn_date','adj_description','adj_deposit_amount','adj_withdrawal_amount',
                                        'tx_kind','counts_as_sales_deposit','confirm_status','hold_reason'];
  v_fill_once text[] := array['bank_account_id','txn_time','balance','dedupe_key','import_file_id'];
  c text;
begin
  if tg_op = 'DELETE' then
    raise exception '銀行明細は削除できません（誤りは管理上の訂正値で直します）';
  end if;
  -- 【段階8】置き換え済み（superseded）の旧行は、そのあと何も変えられない
  if old.match_status = 'superseded' then
    raise exception '銀行の行に置き換え済みの旧行は変更できません';
  end if;
  -- 【段階8】superseded にできるのは、照合待ち（legacy_pending）の旧シートの行だけ。専用の関数（app.bank_supersede=on）を通ったときだけ
  if new.match_status = 'superseded' and not (old.match_status = 'legacy_pending' and old.source_kind = 'legacy_sheet'
       and coalesce(current_setting('app.bank_supersede', true), '') = 'on') then
    raise exception '置き換え済み（superseded）にできるのは、専用の関数を通した、旧シートの照合待ちの行だけです';
  end if;
  -- 原本の事実は変えられない
  if new.txn_date is distinct from old.txn_date or new.description is distinct from old.description
     or new.deposit_amount is distinct from old.deposit_amount or new.withdrawal_amount is distinct from old.withdrawal_amount then
    raise exception '銀行原本の取引情報（日付・摘要・入出金額）は変更できません。管理上の訂正値（adj_*）を使ってください';
  end if;
  if new.legacy_batch is distinct from old.legacy_batch or new.legacy_seq is distinct from old.legacy_seq
     or new.legacy_payload is distinct from old.legacy_payload then
    raise exception '旧シートの控えは変更できません';
  end if;
  -- 空だった原本項目は 1 回だけ埋められる。埋めたあとは変えられない
  foreach c in array v_fill_once loop
    if to_jsonb(old) -> c <> 'null'::jsonb and to_jsonb(new) -> c is distinct from to_jsonb(old) -> c then
      raise exception '原本に結び付いた項目は変更できません: %', c;
    end if;
  end loop;
  if old.source_kind is distinct from new.source_kind and not (old.source_kind = 'legacy_sheet' and new.source_kind in ('playwright', 'manual_csv')) then
    raise exception '取得元は変更できません';
  end if;
  if old.identity_basis is distinct from new.identity_basis and old.match_status not in ('legacy_pending', 'new') then
    raise exception '重複判定の根拠は、照合待ち・取込途中の明細だけ決められます';
  end if;
  -- 確定済みの行
  if old.confirm_status = 'confirmed' and not v_corr then
    foreach c in array v_confirmed_protected loop
      if to_jsonb(new) -> c is distinct from to_jsonb(old) -> c then
        raise exception '確定済みの明細は直接変更できません（訂正の手続きを使ってください）: %', c;
      end if;
    end loop;
    if new.match_status is distinct from old.match_status and not (old.match_status = 'legacy_pending' and new.match_status in ('verified', 'superseded')) then
      raise exception '確定済みの明細の照合状態は直接変更できません（訂正の手続きを使ってください）';
    end if;
  end if;
  -- 履歴
  foreach c in array v_tracked loop
    if to_jsonb(new) -> c is distinct from to_jsonb(old) -> c then
      v_before := v_before || jsonb_build_object(c, to_jsonb(old) -> c);
      v_after  := v_after  || jsonb_build_object(c, to_jsonb(new) -> c);
    end if;
  end loop;
  new.updated_at := now();
  if v_after <> '{}'::jsonb then
    v_kind := case
      when new.match_status = 'superseded' and old.match_status <> 'superseded' then 'supersede'
      when v_corr then 'correct'
      when old.confirm_status = 'open' and new.confirm_status = 'confirmed' then 'confirm'
      when old.confirm_status = 'confirmed' and new.confirm_status = 'open' then 'unconfirm'
      when old.match_status = 'legacy_pending' and new.match_status = 'verified' then 'adopt_legacy'
      when new.match_status = 'held' and old.match_status <> 'held' then 'hold'
      when old.match_status = 'held' and new.match_status <> 'held' then 'release'
      when v_after ? 'store_id' then 'assign_store'
      else 'update' end;
    insert into public.bank_transaction_events (transaction_id, event_kind, before_values, after_values, reason, actor_id, actor_label)
    values (old.id, v_kind, v_before, v_after, nullif(current_setting('app.bank_reason', true), ''), auth.uid(),
            coalesce(nullif(current_setting('app.bank_actor', true), ''), case when auth.uid() is null then 'system:' || coalesce(auth.role(), 'db') else 'user' end));
  end if;
  return new;
end $$;

-- =====================================================================
-- B-4. 日次集計（bank_deposit_daily。段階6の定義に「superseded を除く」を足しただけ）
-- =====================================================================
CREATE OR REPLACE FUNCTION public.bank_deposit_daily(p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date)
 RETURNS TABLE(store_id uuid, corporation_id uuid, deposit_date date, amount numeric, deposit_count integer, entries jsonb, legacy_pending_count integer, held_count integer, held_amount numeric, new_count integer, last_changed_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with me as materialized (
    select public.bank_ledger_admin() as adm, public.bank_global_admin() as g, public.bank_allowed_corp_ids() as corps,
           (select coalesce(array_agg(s.id), '{}'::uuid[]) from public.stores s where public.bank_store_visible(s.id)) as stores
  ), e as (
    select t.*,
           coalesce(t.adj_txn_date, t.txn_date) as eff_date,
           coalesce(t.adj_deposit_amount, t.deposit_amount)
             - (case when t.tx_kind = 'adjustment' then coalesce(t.adj_withdrawal_amount, t.withdrawal_amount) else 0 end) as eff_dep,
           coalesce(t.adj_description, t.description) as eff_desc
      from public.bank_transactions t cross join me
     where t.counts_as_sales_deposit and t.store_id is not null and t.match_status <> 'superseded'
       and (case when me.adm then (me.g or t.corporation_id = any (me.corps)) else t.store_id = any (me.stores) end)
  )
  select e.store_id,
         e.corporation_id,
         e.eff_date,
         coalesce(sum(e.eff_dep) filter (where e.match_status in ('legacy_pending', 'verified')), 0)::numeric,
         (count(*) filter (where e.match_status in ('legacy_pending', 'verified')))::int,
         coalesce(jsonb_agg(jsonb_build_object('a', e.eff_dep, 'm', left(e.eff_desc, 80))
                            order by e.txn_time nulls last, e.created_at, e.id)
                  filter (where e.match_status in ('legacy_pending', 'verified')), '[]'::jsonb),
         (count(*) filter (where e.match_status = 'legacy_pending'))::int,
         (count(*) filter (where e.match_status = 'held'))::int,
         coalesce(sum(e.eff_dep) filter (where e.match_status = 'held'), 0)::numeric,
         (count(*) filter (where e.match_status = 'new'))::int,
         max(e.updated_at)
    from e
   where (e.eff_dep > 0 or e.tx_kind = 'adjustment')
     and (p_from is null or e.eff_date >= p_from) and (p_to is null or e.eff_date <= p_to)
   group by e.store_id, e.corporation_id, e.eff_date
$function$;

-- =====================================================================
-- B-5. 取引単位の対応づけ（bank_legacy_plan。段階4の定義に、置き換えに使われた銀行の行を銀行のみの差異にしない、を足しただけ）
-- =====================================================================
create or replace function public.bank_legacy_plan(p_batch uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_paired int := 0; v_mig int := 0; v_adj int := 0; v_unres int := 0; v_inwin int := 0; v_bank_only int := 0; v_amb int := 0; v_ph int := 0; n int;
begin
  perform public.bank_assert_service();
  if not exists (select 1 from public.bank_legacy_batches where id = p_batch) then raise exception 'バッチが見つかりません'; end if;
  -- 対象の旧行（まだ対応づけていない行だけ。同一性は 内容ハッシュ#出現番号）
  drop table if exists _bl_l; drop table if exists _bl_t; drop table if exists _bl_p;
  create temporary table _bl_l on commit drop as
    select r.id, r.content_hash || '#' || r.ordinal as lkey, r.kind, r.store_id, r.txn_date, r.amount, r.row_no, r.description,
           case when r.token ~ '^\d{1,2}:\d{2}' then lpad(split_part(r.token, ':', 1), 2, '0') || ':' || left(split_part(r.token, ':', 2), 2) end as hhmm
      from public.bank_legacy_rows r
     where r.batch_id = p_batch and not exists (select 1 from public.bank_legacy_links k where k.legacy_key = r.content_hash || '#' || r.ordinal);
  -- A. 店舗が決まらない行・手動の調整行
  insert into public.bank_legacy_links (legacy_key, first_batch_id, kind, basis)
    select lkey, p_batch, 'unresolved', 'no_store' from _bl_l where store_id is null on conflict (legacy_key) do nothing;
  get diagnostics v_unres = row_count;
  insert into public.bank_diff_items (batch_id, sig, kind, store_id, txn_date, amount, description, legacy_keys, detail)
    select p_batch, 'unresolved|' || lkey, 'unresolved_store', null, txn_date, amount, description, array[lkey], jsonb_build_object('row_no', row_no)
      from _bl_l where store_id is null on conflict (sig) do nothing;
  insert into public.bank_legacy_links (legacy_key, first_batch_id, kind, basis)
    select lkey, p_batch, 'adjustment', 'manual_adjustment' from _bl_l where store_id is not null and kind = 'adjustment' on conflict (legacy_key) do nothing;
  get diagnostics v_adj = row_count;
  insert into public.bank_diff_items (batch_id, sig, kind, store_id, txn_date, amount, description, legacy_keys, detail)
    select p_batch, 'adjustment|' || lkey, 'manual_adjustment', store_id, txn_date, amount, description, array[lkey],
           -- 個別確認の対象: 高額（300 万円以上）・マイナス・ゼロ（金額が 0 以下）。複数に当てはまる行も 1 件として数える（review_class は 1 つ）。
           -- numbers_preserved: 移行で数字は維持される（自動）。この差異の「承認」は、調整内容が正当かどうかの確認で、数字の維持とは別。
           jsonb_build_object('row_no', row_no, 'high', abs(amount) >= 3000000, 'negative', amount < 0, 'zero', amount = 0,
                              'review_class', case when amount <= 0 or abs(amount) >= 3000000 then 'individual' else 'bulk' end, 'numbers_preserved', true)
      from _bl_l where store_id is not null and kind = 'adjustment' on conflict (sig) do nothing;
  -- B. 銀行CSV由来の明細（まだ旧行と結んでいないもの）
  create temporary table _bl_t on commit drop as
    select t.id, t.store_id, t.txn_date, t.deposit_amount as amount, t.txn_time, t.dedupe_key, t.match_status,
           to_char(t.txn_time, 'HH24:MI') as hhmm
      from public.bank_transactions t
     where t.source_kind in ('playwright', 'manual_csv') and t.counts_as_sales_deposit and t.deposit_amount > 0 and t.store_id is not null
       and t.match_status in ('verified', 'held')
       and not exists (select 1 from public.bank_legacy_links k where k.kind = 'paired' and k.transaction_id = t.id)
       and not exists (select 1 from public.bank_legacy_supersede s where s.bank_tx_id = t.id);   -- 【段階8】置き換えに使われた銀行の行は、銀行のみの差異にしない
  -- C. 対応づけ: ①時:分が一致するもの同士 ②残りを、その日その金額の中で順番に
  create temporary table _bl_p (lid uuid, lkey text, tid uuid, basis text, confidence text) on commit drop;
  insert into _bl_p
    select l.id, l.lkey, t.id, 'time', 'auto'
      from (select *, row_number() over (partition by store_id, txn_date, amount, hhmm order by row_no) rn from _bl_l where kind = 'atm' and store_id is not null and hhmm is not null) l
      join (select *, row_number() over (partition by store_id, txn_date, amount, hhmm order by txn_time, dedupe_key) rn from _bl_t where hhmm is not null) t
        on l.store_id = t.store_id and l.txn_date = t.txn_date and l.amount = t.amount and l.hhmm = t.hhmm and l.rn = t.rn;
  insert into _bl_p
    select l.id, l.lkey, t.id, case when g.nl = 1 and g.nt = 1 then 'single' else 'order' end, case when g.nl = 1 and g.nt = 1 then 'auto' else 'proposed' end
      from (select *, row_number() over (partition by store_id, txn_date, amount order by row_no) rn from _bl_l l0
             where kind = 'atm' and store_id is not null and not exists (select 1 from _bl_p p where p.lid = l0.id)) l
      join (select *, row_number() over (partition by store_id, txn_date, amount order by txn_time nulls last, dedupe_key) rn from _bl_t t0
             where not exists (select 1 from _bl_p p where p.tid = t0.id)) t
        on l.store_id = t.store_id and l.txn_date = t.txn_date and l.amount = t.amount and l.rn = t.rn
      join (select store_id, txn_date, amount, count(*) filter (where src = 'l') nl, count(*) filter (where src = 't') nt
              from (select store_id, txn_date, amount, 'l' src from _bl_l where kind = 'atm' and store_id is not null
                    union all select store_id, txn_date, amount, 't' from _bl_t) u group by 1, 2, 3) g
        on g.store_id = l.store_id and g.txn_date = l.txn_date and g.amount = l.amount;
  insert into public.bank_legacy_links (legacy_key, first_batch_id, kind, transaction_id, basis, confidence)
    select lkey, p_batch, 'paired', tid, basis, confidence from _bl_p on conflict (legacy_key) do nothing;
  get diagnostics v_paired = row_count;
  insert into public.bank_diff_items (batch_id, sig, kind, store_id, txn_date, amount, description, legacy_keys, transaction_ids, detail)
    select p_batch, 'ambiguous|' || p.lkey, 'ambiguous_pair', l.store_id, l.txn_date, l.amount, l.description, array[p.lkey], array[p.tid], jsonb_build_object('basis', p.basis)
      from _bl_p p join _bl_l l on l.id = p.lid where p.confidence = 'proposed' on conflict (sig) do nothing;
  get diagnostics v_amb = row_count;
  -- 旧シートに対応があるのに、銀行側の明細が保留のままのもの（例: 店舗名の別表記で「旧に無い」と見えていた入金）。保留の行は集計に入らないので、旧と数字がずれる → 人が解くまで差異として残す
  insert into public.bank_diff_items (batch_id, sig, kind, store_id, txn_date, amount, description, legacy_keys, transaction_ids, status, detail)
    select p_batch, 'pairedheld|' || p.tid, 'paired_held', l.store_id, l.txn_date, l.amount, l.description, array[p.lkey], array[p.tid], 'held',
           jsonb_build_object('hold_reason', tx.hold_reason, 'basis', p.basis)
      from _bl_p p join _bl_l l on l.id = p.lid join public.bank_transactions tx on tx.id = p.tid where tx.match_status = 'held' on conflict (sig) do nothing;
  get diagnostics v_ph = row_count;
  -- D. 対応が無い旧行。銀行CSVの期間より前・銀行口座が無い店舗は「旧のみ」として移行する（数字を保つ）。
  --    【段階4で変更】銀行CSVの期間の中で、まだ銀行の明細と対応しない旧行は、移行せず「旧のみ（要確認）」の差異にだけ出す（リンクを作らない）。
  --    並行稼働中は、銀行側の取込が遅れただけのことがあり、先に移行すると、あとで銀行の明細が入ったときに二重に数えてしまうため。
  --    次の取り出しで銀行の明細と対応が取れたら、自動で対応づけ、差異を解消済みにする。
  insert into public.bank_legacy_links (legacy_key, first_batch_id, kind, basis)
    select l.lkey, p_batch, 'migrated', case when cov.d0 is null then 'no_bank_account' else 'before_csv_window' end
      from _bl_l l left join (select store_id, min(txn_date) d0 from public.bank_transactions where source_kind in ('playwright', 'manual_csv') and store_id is not null group by 1) cov on cov.store_id = l.store_id
     where l.kind = 'atm' and l.store_id is not null and not exists (select 1 from _bl_p p where p.lid = l.id)
       and (cov.d0 is null or l.txn_date < cov.d0)
    on conflict (legacy_key) do nothing;
  get diagnostics v_mig = row_count;
  insert into public.bank_diff_items (batch_id, sig, kind, store_id, txn_date, amount, description, legacy_keys, detail)
    select p_batch, 'inwin|' || l.lkey, 'legacy_only_in_window', l.store_id, l.txn_date, l.amount, l.description, array[l.lkey],
           jsonb_build_object('row_no', l.row_no, 'timing', l.txn_date >= (now() at time zone 'Asia/Tokyo')::date - 1)
      from _bl_l l join (select store_id, min(txn_date) d0 from public.bank_transactions where source_kind in ('playwright', 'manual_csv') and store_id is not null group by 1) cov on cov.store_id = l.store_id
     where l.kind = 'atm' and l.store_id is not null and l.txn_date >= cov.d0 and not exists (select 1 from _bl_p p where p.lid = l.id)
    on conflict (sig) do nothing;
  get diagnostics v_inwin = row_count;
  -- E. 旧に対応が無い銀行の明細 → 差異（保留中の行は held、それ以外は open。当日分は時刻差の可能性を detail に残す）
  insert into public.bank_diff_items (batch_id, sig, kind, store_id, txn_date, amount, description, transaction_ids, status, detail)
    select p_batch, 'bankonly|' || t.id, 'bank_only', t.store_id, t.txn_date, t.amount, tx.description, array[t.id],
           case when t.match_status = 'held' then 'held' else 'open' end,
           jsonb_build_object('match_status', t.match_status, 'hold_reason', tx.hold_reason, 'timing', t.txn_date >= (now() at time zone 'Asia/Tokyo')::date)
      from _bl_t t join public.bank_transactions tx on tx.id = t.id
     where not exists (select 1 from _bl_p p where p.tid = t.id) on conflict (sig) do nothing;
  get diagnostics v_bank_only = row_count;
  return jsonb_build_object('paired', v_paired, 'migrated', v_mig, 'adjustments', v_adj, 'unresolved', v_unres,
                            'ambiguous_pairs', v_amb, 'paired_held', v_ph, 'legacy_only_in_window', v_inwin, 'bank_only', v_bank_only);
end $$;
revoke all on function public.bank_legacy_plan(uuid) from public, anon, authenticated;
grant execute on function public.bank_legacy_plan(uuid) to service_role;

-- =====================================================================
-- B-6. 二重計上の解消（サービスロール専用）
--   旧行（legacy_pending・旧シート由来・売上入金・調整でない・店舗あり）と、銀行の行（verified・銀行CSV由来・売上入金・調整でない・店舗あり・まだ旧行と対応づいていない）を、
--   「同じ店舗・同じ日付・同じ金額」のグループで数える。旧と銀行が同数（1 件以上）で、訂正済みの行を含まないグループだけ、順番に 1 対 1 で対応づけ、旧行を superseded にする。
--   同数でないグループ・訂正済みを含むグループは、何もせず mismatch_groups として返す（人が確認）。
--   絞り込み: p_account（その口座の銀行の行だけのグループ）／p_store（その店舗）。両方空なら全体。p_dry_run=true なら何も変えず、結果だけ返す。
--   対応づけた銀行の行の「銀行のみ」の差異（open・held）は、resolved にする。
-- =====================================================================
create or replace function public.bank_legacy_supersede_run(p_account uuid default null, p_store uuid default null, p_reason text default null, p_dry_run boolean default false)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_n int := 0; v_groups int := 0; v_mis jsonb := '[]'::jsonb; v_mis_n int := 0; v_items int := 0;
begin
  perform public.bank_assert_service();
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  perform pg_advisory_xact_lock(hashtext('bank_legacy_supersede_run'));
  drop table if exists _bs_l; drop table if exists _bs_b; drop table if exists _bs_g; drop table if exists _bs_p;
  create temporary table _bs_l on commit drop as
    select t.id, t.store_id, t.corporation_id, t.txn_date, t.deposit_amount amount, t.is_adjusted, t.legacy_batch, t.legacy_seq
      from public.bank_transactions t
     where t.source_kind = 'legacy_sheet' and t.match_status = 'legacy_pending' and t.counts_as_sales_deposit and t.tx_kind <> 'adjustment'
       and t.store_id is not null and t.deposit_amount > 0
       and not exists (select 1 from public.bank_legacy_supersede s where s.legacy_tx_id = t.id);
  create temporary table _bs_b on commit drop as
    select t.id, t.bank_account_id, t.store_id, t.txn_date, t.deposit_amount amount, t.is_adjusted, t.txn_time, t.dedupe_key
      from public.bank_transactions t
     where t.source_kind in ('playwright', 'manual_csv') and t.match_status = 'verified' and t.counts_as_sales_deposit and t.tx_kind <> 'adjustment'
       and t.store_id is not null and t.deposit_amount > 0
       and not exists (select 1 from public.bank_legacy_links k where k.kind = 'paired' and k.transaction_id = t.id)
       and not exists (select 1 from public.bank_legacy_supersede s where s.bank_tx_id = t.id);
  -- グループ（店舗×日付×金額）。口座で絞るときは、そのグループの銀行の行がすべてその口座のものだけ、処理の対象にする（ほかの口座にまたがるグループは絞り込みなしの実行で扱う）
  create temporary table _bs_g on commit drop as
    select q.*,
           (q.in_scope and q.nl > 0 and q.nl = q.nb and not q.has_adj and (p_account is null or q.accts = array[p_account])) as eligible,
           (q.in_scope and q.nl > 0 and q.nb > 0 and (q.nl <> q.nb or q.has_adj)) as mismatch
      from (select u.store_id, u.txn_date, u.amount,
                   count(*) filter (where u.src = 'l') nl, count(*) filter (where u.src = 'b') nb, bool_or(u.is_adjusted) has_adj,
                   coalesce(array_agg(distinct u.acct) filter (where u.src = 'b'), '{}'::uuid[]) accts,
                   ((p_store is null or u.store_id = p_store)
                    and (p_account is null or p_account = any (coalesce(array_agg(distinct u.acct) filter (where u.src = 'b'), '{}'::uuid[])))) as in_scope
              from (select store_id, txn_date, amount, is_adjusted, 'l' src, null::uuid acct from _bs_l
                    union all select store_id, txn_date, amount, is_adjusted, 'b', bank_account_id from _bs_b) u
             group by u.store_id, u.txn_date, u.amount) q;
  create temporary table _bs_p on commit drop as
    select l.id lid, b.id bid, l.store_id, l.corporation_id, l.txn_date, l.amount
      from (select *, row_number() over (partition by store_id, txn_date, amount order by legacy_batch, legacy_seq, id) rn from _bs_l) l
      join (select *, row_number() over (partition by store_id, txn_date, amount order by txn_time nulls last, dedupe_key, id) rn from _bs_b) b
        on b.store_id = l.store_id and b.txn_date = l.txn_date and b.amount = l.amount and b.rn = l.rn
      join _bs_g g on g.store_id = l.store_id and g.txn_date = l.txn_date and g.amount = l.amount and g.eligible;
  select count(*) into v_n from _bs_p;
  select count(*) into v_groups from _bs_g where eligible;
  select count(*) into v_mis_n from _bs_g where mismatch;
  select coalesce(jsonb_agg(jsonb_build_object('store_id', x.store_id, 'date', x.txn_date, 'amount', x.amount, 'legacy_count', x.nl, 'bank_count', x.nb,
                                               'why', case when x.nl <> x.nb then 'count_differs' else 'adjusted_row' end) order by x.txn_date, x.store_id, x.amount), '[]'::jsonb)
    into v_mis from (select * from _bs_g where mismatch order by txn_date, store_id, amount limit 200) x;
  if not p_dry_run and v_n > 0 then
    perform set_config('app.bank_supersede', 'on', true); perform set_config('app.bank_reason', btrim(p_reason), true);
    insert into public.bank_legacy_supersede (legacy_tx_id, bank_tx_id, store_id, corporation_id, txn_date, amount, reason, actor_label)
      select lid, bid, store_id, corporation_id, txn_date, amount, btrim(p_reason), 'system:' || coalesce(auth.role(), 'db') from _bs_p;
    update public.bank_transactions set match_status = 'superseded' where id in (select lid from _bs_p);
    update public.bank_diff_items d set status = 'resolved', decided_at = now(), decided_reason = '自動: 旧行を銀行の行に置き換えた（段階8）', resolved_at = now()
     where d.kind = 'bank_only' and d.status in ('open', 'held') and cardinality(d.transaction_ids) = 1 and d.transaction_ids[1] in (select bid from _bs_p);
    get diagnostics v_items = row_count;
    perform set_config('app.bank_supersede', '', true); perform set_config('app.bank_reason', '', true);
  end if;
  return jsonb_build_object('ok', true, 'dry_run', p_dry_run, 'superseded', case when p_dry_run then 0 else v_n end, 'would_supersede', v_n, 'groups_matched', v_groups,
                            'bank_only_items_resolved', v_items, 'mismatch_group_count', v_mis_n, 'mismatch_groups', v_mis);
end $$;
revoke all on function public.bank_legacy_supersede_run(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.bank_legacy_supersede_run(uuid, uuid, text, boolean) to service_role;

-- =====================================================================
-- A-1. 銀行口座と店舗の紐付けの期間
--   口座所有法人（owner）と売上帰属法人（sales）は別の列で、別でもよい（例: 口座はA法人名義だが、売上は B 法人の店舗のもの）。
--   売上帰属法人は、その店舗の「適用開始日に有効な運営法人」（store_corporation_on）を保存する。
--   期間は「候補」。明細への反映（bank_period_apply）は、境界の明細を除いて行う。
-- =====================================================================
create table if not exists public.bank_account_store_periods (
  id                   uuid primary key default gen_random_uuid(),
  bank_account_id      uuid not null references public.bank_accounts (id),
  store_id             uuid not null references public.stores (id),
  owner_corporation_id uuid references public.corporations (id),     -- 口座の所有法人（bank_accounts.corporation_id の写し）
  sales_corporation_id uuid references public.corporations (id),     -- 売上の帰属法人（適用開始日に有効な、その店舗の運営法人）
  valid_from           date not null,
  valid_to             date,                                         -- 含む。null＝現在も有効
  reason               text not null check (btrim(reason) <> ''),    -- 紐付け理由
  created_by           uuid,
  created_by_label     text,
  created_at           timestamptz not null default now(),
  updated_by           uuid,
  updated_by_label     text,
  updated_at           timestamptz not null default now(),
  constraint bank_acct_store_periods_range check (valid_to is null or valid_to >= valid_from)
);
create index if not exists bank_acct_store_periods_idx on public.bank_account_store_periods (bank_account_id, valid_from);

-- 変更履歴（追記専用）。変更前後・実行者・理由・日時
create table if not exists public.bank_account_store_period_history (
  id              uuid primary key default gen_random_uuid(),
  period_id       uuid not null references public.bank_account_store_periods (id),
  bank_account_id uuid not null references public.bank_accounts (id),
  action          text not null check (action in ('add', 'end', 'correct')),
  before_values   jsonb not null default '{}'::jsonb,
  after_values    jsonb not null,
  reason          text not null check (btrim(reason) <> ''),
  actor_id        uuid,
  actor_label     text,
  created_at      timestamptz not null default now()
);
-- 履歴も、専用の関数を通らない追加はできない（履歴の偽造防止）
create or replace function public.bank_period_hist_guard() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('app.bank_period_fn', true), '') <> 'on' then
    raise exception '期間の変更履歴は、専用の関数（bank_period_add・bank_period_end・bank_period_correct）だけが書き込めます';
  end if;
  return new;
end $$;
revoke all on function public.bank_period_hist_guard() from public, anon, authenticated;
drop trigger if exists bank_period_hist_guard_trg on public.bank_account_store_period_history;
create trigger bank_period_hist_guard_trg before insert on public.bank_account_store_period_history for each row execute function public.bank_period_hist_guard();
create index if not exists bank_acct_store_period_hist_idx on public.bank_account_store_period_history (bank_account_id, created_at desc);
create index if not exists bank_acct_store_period_hist_period_idx on public.bank_account_store_period_history (period_id, created_at desc);
drop trigger if exists bank_acct_store_period_hist_append_only on public.bank_account_store_period_history;
create trigger bank_acct_store_period_hist_append_only before update or delete on public.bank_account_store_period_history for each row execute function public.bank_append_only();

-- 守り: 削除不可／専用の関数（app.bank_period_fn=on）を通らない変更は不可／口座・店舗・所有法人・作成者は変えられない／同じ口座の期間の重なりを禁止
--   （同じ口座の行を先にロックして、同時に 2 つ入れても重ならないようにする）。期間のある口座は、口座に店舗を直接付けない（店舗は期間から決める）。
create or replace function public.bank_period_guard() returns trigger language plpgsql as $$
declare v_acct public.bank_accounts%rowtype; v_o public.bank_account_store_periods%rowtype;
begin
  if tg_op = 'DELETE' then raise exception '口座と店舗の紐付けの期間は削除できません（終了日を入れるか、訂正します）'; end if;
  if coalesce(current_setting('app.bank_period_fn', true), '') <> 'on' then
    raise exception '口座と店舗の紐付けの期間は、専用の関数（bank_period_add・bank_period_end・bank_period_correct）だけで変更できます';
  end if;
  select * into v_acct from public.bank_accounts where id = new.bank_account_id for update;
  if tg_op = 'UPDATE' and (new.bank_account_id is distinct from old.bank_account_id or new.store_id is distinct from old.store_id
      or new.owner_corporation_id is distinct from old.owner_corporation_id or new.reason is distinct from old.reason
      or new.created_by is distinct from old.created_by or new.created_at is distinct from old.created_at) then
    raise exception '期間の口座・店舗・所有法人・理由・作成者は変更できません（終了日を入れて、新しい期間を足します）';
  end if;
  if tg_op = 'INSERT' then
    if v_acct.store_id is not null then raise exception '口座に店舗が直接紐付いているため、期間は足せません（期間のある口座は、口座に店舗を持たせません）'; end if;
    if v_acct.usage_mode = 'multi' then raise exception '複数店舗で共有する口座は、期間では管理できません（取引単位で紐付けます）'; end if;
  end if;
  select * into v_o from public.bank_account_store_periods p
   where p.bank_account_id = new.bank_account_id and p.id <> new.id
     and p.valid_from <= coalesce(new.valid_to, date '9999-12-31') and coalesce(p.valid_to, date '9999-12-31') >= new.valid_from limit 1;
  if found then
    raise exception '同じ口座の期間が重なります（既存の期間: % 〜 %）', v_o.valid_from, coalesce(v_o.valid_to::text, '現在');
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke all on function public.bank_period_guard() from public, anon, authenticated;
drop trigger if exists bank_period_guard_trg on public.bank_account_store_periods;
create trigger bank_period_guard_trg before insert or update or delete on public.bank_account_store_periods for each row execute function public.bank_period_guard();

-- 期間のある口座に、口座ぜんぶを一括で店舗に付ける操作（bank_account_assign_store・口座の登録関数の店舗指定）を使えなくする
create or replace function public.bank_account_period_guard() returns trigger language plpgsql as $$
begin
  if new.store_id is distinct from old.store_id and exists (select 1 from public.bank_account_store_periods p where p.bank_account_id = new.id) then
    raise exception '期間のある口座は、口座ぜんぶを一括で店舗に付けられません（過去の入金まで一括で計上してしまうため）。期間の関数（bank_period_apply など）か、取引単位の bank_tx_assign_store を使ってください';
  end if;
  if new.usage_mode is distinct from old.usage_mode and new.usage_mode = 'multi' and exists (select 1 from public.bank_account_store_periods p where p.bank_account_id = new.id) then
    raise exception '期間のある口座は、複数店舗で共有する口座にできません';
  end if;
  return new;
end $$;
revoke all on function public.bank_account_period_guard() from public, anon, authenticated;
drop trigger if exists bank_account_period_guard_trg on public.bank_accounts;
create trigger bank_account_period_guard_trg before update on public.bank_accounts for each row execute function public.bank_account_period_guard();

-- 権限（読み取りは法人別。所有法人か売上帰属法人のどちらかを見られる管理者）。書き込みは関数だけ
alter table public.bank_account_store_periods enable row level security;
alter table public.bank_account_store_period_history enable row level security;
drop policy if exists bank_acct_store_periods_read on public.bank_account_store_periods;
create policy bank_acct_store_periods_read on public.bank_account_store_periods for select to authenticated
  using (public.bank_ledger_admin() and (public.bank_corp_ok(owner_corporation_id) or public.bank_corp_ok(sales_corporation_id)));
drop policy if exists bank_acct_store_period_hist_read on public.bank_account_store_period_history;
create policy bank_acct_store_period_hist_read on public.bank_account_store_period_history for select to authenticated
  using (public.bank_ledger_admin() and exists (select 1 from public.bank_account_store_periods p where p.id = period_id));   -- 期間の行ポリシー（法人別）がそのまま効く
revoke all on public.bank_account_store_periods, public.bank_account_store_period_history from anon, authenticated;
grant select on public.bank_account_store_periods, public.bank_account_store_period_history to authenticated;

-- =====================================================================
-- A-2. 期間の追加・終了・訂正（本部・社長・マスター。閲覧専用の付与者は不可。理由が必須。口座の所有法人と店舗の売上帰属法人の両方を見られること）
-- =====================================================================
create or replace function public.bank_period_add(p_account uuid, p_store uuid, p_from date, p_to date, p_reason text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_acct public.bank_accounts%rowtype; v_name text; v_sales uuid; v_id uuid;
begin
  if not (public.bank_ledger_admin() and public.bank_write_ok()) then raise exception '権限がありません（閲覧専用の権限では、期間の変更はできません）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if p_from is null then raise exception '適用開始日が必要です'; end if;
  if p_to is not null and p_to < p_from then raise exception '適用終了日は、適用開始日以降にしてください'; end if;
  select * into v_acct from public.bank_accounts where id = p_account for update;
  if not found then raise exception '口座が見つかりません'; end if;
  if not public.bank_corp_ok(v_acct.corporation_id) then raise exception '権限がありません（この口座の法人を見る権限がありません）'; end if;
  if not exists (select 1 from public.stores where id = p_store) then raise exception '店舗が見つかりません'; end if;
  v_sales := public.store_corporation_on(p_store, p_from);
  if not public.bank_corp_ok(v_sales) then raise exception '権限がありません（紐付け先の店舗の運営法人を見る権限がありません）'; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  perform set_config('app.bank_period_fn', 'on', true);
  insert into public.bank_account_store_periods (bank_account_id, store_id, owner_corporation_id, sales_corporation_id, valid_from, valid_to, reason, created_by, created_by_label, updated_by, updated_by_label)
    values (p_account, p_store, v_acct.corporation_id, v_sales, p_from, p_to, btrim(p_reason), auth.uid(), coalesce(v_name, 'user'), auth.uid(), coalesce(v_name, 'user')) returning id into v_id;
  insert into public.bank_account_store_period_history (period_id, bank_account_id, action, before_values, after_values, reason, actor_id, actor_label)
    values (v_id, p_account, 'add', '{}'::jsonb, jsonb_build_object('store_id', p_store, 'owner_corporation_id', v_acct.corporation_id, 'sales_corporation_id', v_sales, 'valid_from', p_from, 'valid_to', p_to),
            btrim(p_reason), auth.uid(), coalesce(v_name, 'user'));
  perform set_config('app.bank_period_fn', '', true);
  return jsonb_build_object('ok', true, 'period_id', v_id, 'sales_corporation_id', v_sales, 'transactions_changed', 0);
end $$;
revoke all on function public.bank_period_add(uuid, uuid, date, date, text) from public, anon;
grant execute on function public.bank_period_add(uuid, uuid, date, date, text) to authenticated, service_role;

-- 期間の終了（現在も有効な期間に、終了日を入れる）
create or replace function public.bank_period_end(p_period uuid, p_to date, p_reason text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_p public.bank_account_store_periods%rowtype; v_name text;
begin
  if not (public.bank_ledger_admin() and public.bank_write_ok()) then raise exception '権限がありません（閲覧専用の権限では、期間の変更はできません）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if p_to is null then raise exception '適用終了日が必要です'; end if;
  select * into v_p from public.bank_account_store_periods where id = p_period for update;
  if not found then raise exception '期間が見つかりません'; end if;
  if not (public.bank_corp_ok(v_p.owner_corporation_id) and public.bank_corp_ok(v_p.sales_corporation_id)) then raise exception '権限がありません（この期間の法人を見る権限がありません）'; end if;
  if v_p.valid_to is not null then raise exception 'この期間には、すでに終了日があります（変えるときは、期間の訂正を使ってください）'; end if;
  if p_to < v_p.valid_from then raise exception '適用終了日は、適用開始日以降にしてください'; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  perform set_config('app.bank_period_fn', 'on', true);
  update public.bank_account_store_periods set valid_to = p_to, updated_by = auth.uid(), updated_by_label = coalesce(v_name, 'user') where id = p_period;
  insert into public.bank_account_store_period_history (period_id, bank_account_id, action, before_values, after_values, reason, actor_id, actor_label)
    values (p_period, v_p.bank_account_id, 'end', jsonb_build_object('valid_to', v_p.valid_to), jsonb_build_object('valid_to', p_to), btrim(p_reason), auth.uid(), coalesce(v_name, 'user'));
  perform set_config('app.bank_period_fn', '', true);
  return jsonb_build_object('ok', true, 'period_id', p_period, 'valid_to', p_to, 'transactions_changed', 0);
end $$;
revoke all on function public.bank_period_end(uuid, date, text) from public, anon;
grant execute on function public.bank_period_end(uuid, date, text) to authenticated, service_role;

-- 期間の訂正（適用開始日・適用終了日を、指定した値にする。p_to が空なら「現在も有効」）。
--   すでにこの期間で店舗を付けた明細は、動かさない（新しい範囲の外になった明細の件数を返す。直すときは、紐付けの取り消し bank_assignment_revert を使う）。
create or replace function public.bank_period_correct(p_period uuid, p_from date, p_to date, p_reason text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_p public.bank_account_store_periods%rowtype; v_name text; v_sales uuid; v_outside int := 0;
begin
  if not (public.bank_ledger_admin() and public.bank_write_ok()) then raise exception '権限がありません（閲覧専用の権限では、期間の変更はできません）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  if p_from is null then raise exception '適用開始日が必要です'; end if;
  if p_to is not null and p_to < p_from then raise exception '適用終了日は、適用開始日以降にしてください'; end if;
  select * into v_p from public.bank_account_store_periods where id = p_period for update;
  if not found then raise exception '期間が見つかりません'; end if;
  if not (public.bank_corp_ok(v_p.owner_corporation_id) and public.bank_corp_ok(v_p.sales_corporation_id)) then raise exception '権限がありません（この期間の法人を見る権限がありません）'; end if;
  if p_from is not distinct from v_p.valid_from and p_to is not distinct from v_p.valid_to then raise exception '変更がありません'; end if;
  v_sales := public.store_corporation_on(v_p.store_id, p_from);
  if not public.bank_corp_ok(v_sales) then raise exception '権限がありません（紐付け先の店舗の運営法人を見る権限がありません）'; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  perform set_config('app.bank_period_fn', 'on', true);
  update public.bank_account_store_periods set valid_from = p_from, valid_to = p_to, sales_corporation_id = v_sales, updated_by = auth.uid(), updated_by_label = coalesce(v_name, 'user') where id = p_period;
  insert into public.bank_account_store_period_history (period_id, bank_account_id, action, before_values, after_values, reason, actor_id, actor_label)
    values (p_period, v_p.bank_account_id, 'correct', jsonb_build_object('valid_from', v_p.valid_from, 'valid_to', v_p.valid_to, 'sales_corporation_id', v_p.sales_corporation_id),
            jsonb_build_object('valid_from', p_from, 'valid_to', p_to, 'sales_corporation_id', v_sales), btrim(p_reason), auth.uid(), coalesce(v_name, 'user'));
  perform set_config('app.bank_period_fn', '', true);
  select count(*) into v_outside from public.bank_assignment_history h join public.bank_transactions t on t.id = h.transaction_id
   where h.kind = 'transaction' and h.action = 'assign' and h.after_values ->> 'period_id' = p_period::text
     and not exists (select 1 from public.bank_assignment_history r where r.reverts_id = h.id)
     and t.store_id = v_p.store_id and (t.txn_date < p_from or (p_to is not null and t.txn_date > p_to));
  return jsonb_build_object('ok', true, 'period_id', p_period, 'transactions_changed', 0, 'applied_transactions_now_outside_range', v_outside);
end $$;
revoke all on function public.bank_period_correct(uuid, date, date, text) from public, anon;
grant execute on function public.bank_period_correct(uuid, date, date, text) to authenticated, service_role;

-- 期間の一覧（読み取り。法人別。口座番号は出さず、末尾 4 桁だけ）
create or replace function public.bank_period_list(p_account uuid default null)
returns table (period_id uuid, bank_account_id uuid, bank_code text, account_last4 text, store_id uuid, store_name text, owner_corporation_id uuid, sales_corporation_id uuid,
               valid_from date, valid_to date, reason text, created_by_label text, created_at timestamptz, updated_by_label text, updated_at timestamptz)
language sql stable security definer set search_path to 'public' as $$
  select p.id, p.bank_account_id, a.bank_code, a.account_last4, p.store_id, s.name, p.owner_corporation_id, p.sales_corporation_id, p.valid_from, p.valid_to, p.reason,
         p.created_by_label, p.created_at, p.updated_by_label, p.updated_at
    from public.bank_account_store_periods p join public.bank_accounts a on a.id = p.bank_account_id join public.stores s on s.id = p.store_id
   where public.bank_ledger_admin() and (public.bank_corp_ok(p.owner_corporation_id) or public.bank_corp_ok(p.sales_corporation_id))
     and (p_account is null or p.bank_account_id = p_account)
   order by a.bank_code, a.account_last4, p.valid_from
$$;
revoke all on function public.bank_period_list(uuid) from public, anon;
grant execute on function public.bank_period_list(uuid) to authenticated, service_role;

-- 変更履歴の一覧（読み取り。法人別）
create or replace function public.bank_period_history(p_account uuid default null, p_period uuid default null)
returns table (history_id uuid, period_id uuid, bank_account_id uuid, action text, before_values jsonb, after_values jsonb, reason text, actor_label text, created_at timestamptz)
language sql stable security definer set search_path to 'public' as $$
  select h.id, h.period_id, h.bank_account_id, h.action, h.before_values, h.after_values, h.reason, h.actor_label, h.created_at
    from public.bank_account_store_period_history h join public.bank_account_store_periods p on p.id = h.period_id
   where public.bank_ledger_admin() and (public.bank_corp_ok(p.owner_corporation_id) or public.bank_corp_ok(p.sales_corporation_id))
     and (p_account is null or h.bank_account_id = p_account) and (p_period is null or h.period_id = p_period)
   order by h.created_at, h.id
$$;
revoke all on function public.bank_period_history(uuid, uuid) from public, anon;
grant execute on function public.bank_period_history(uuid, uuid) to authenticated, service_role;

-- =====================================================================
-- A-3. 期間による候補と境界フラグ（内部関数。誰にも直接は呼ばせない）
--   対象: その口座の「店舗未確定・未確定（open）・未訂正」の明細。
--   candidate_period_id: 入金日を含む期間（無ければ空）。
--   境界（is_boundary）: ①どの期間にも入らない（no_period／隙間 gap）②いずれかの期間の開始日・終了日から p_days 日以内（near_start／near_end）。
-- =====================================================================
create or replace function public.bank_period_candidates(p_account uuid, p_days integer default 7)
returns table (transaction_id uuid, corporation_id uuid, txn_date date, description text, deposit_amount bigint, withdrawal_amount bigint, counts_as_sales_deposit boolean,
               candidate_period_id uuid, candidate_store_id uuid, candidate_sales_corporation_id uuid, is_boundary boolean, boundary_kind text)
language sql stable security definer set search_path to 'public' as $$
  select t.id, t.corporation_id, t.txn_date, t.description, t.deposit_amount, t.withdrawal_amount, t.counts_as_sales_deposit,
         k.pid, per.store_id, per.sales_corporation_id,
         (k.pid is null or k.near_start or k.near_end),
         case when k.pid is null and k.any_before and k.any_after then 'gap'
              when k.pid is null then 'no_period'
              when k.near_start then 'near_start'
              when k.near_end then 'near_end'
              else null end
    from public.bank_transactions t
    left join lateral (
      select (array_agg(p.id order by p.valid_from) filter (where p.valid_from <= t.txn_date and coalesce(p.valid_to, date '9999-12-31') >= t.txn_date))[1] pid,
             coalesce(bool_or(abs(t.txn_date - p.valid_from) <= p_days), false) near_start,
             coalesce(bool_or(p.valid_to is not null and abs(t.txn_date - p.valid_to) <= p_days), false) near_end,
             coalesce(bool_or(p.valid_to is not null and p.valid_to < t.txn_date), false) any_before,
             coalesce(bool_or(p.valid_from > t.txn_date), false) any_after
        from public.bank_account_store_periods p where p.bank_account_id = t.bank_account_id) k on true
    left join public.bank_account_store_periods per on per.id = k.pid
   where t.bank_account_id = p_account and t.store_id is null and t.confirm_status = 'open' and not t.is_adjusted
   order by t.txn_date, t.created_at, t.id
$$;
revoke all on function public.bank_period_candidates(uuid, integer) from public, anon, authenticated, service_role;

-- 候補と境界フラグの確認（読み取り。法人別）。何も書かない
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

-- =====================================================================
-- A-4. 期間による店舗の反映
--   既存の bank_tx_assign_store と同じ守り: 未確定（open）・未訂正・店舗未確定の明細だけ。確定済み・訂正済み・すでに店舗が付いた明細は動かさない。
--   境界ではない明細だけに、期間の店舗と、その日に有効な運営法人（store_corporation_on）を付ける。履歴 bank_assignment_history に残る（理由必須）。
--   境界の明細・どの期間にも入らない明細は付けない（bank_tx_assign_store で 1 件ずつ決める）。何度流しても同じ。
--   p_include_boundary=true のときだけ、境界の明細（期間には入っているもの）も付ける。どの期間にも入らない明細は、それでも付けない。
-- =====================================================================
create or replace function public.bank_period_apply_core(p_account uuid, p_reason text, p_include_boundary boolean, p_days integer)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare v_name text; v_n int := 0; v_boundary int := 0; v_noperiod int := 0; v_left int := 0; v_svc boolean := coalesce(auth.role(), '') = 'service_role';
begin
  perform 1 from public.bank_accounts where id = p_account for update;
  if not found then raise exception '口座が見つかりません'; end if;
  select coalesce(u.name, u.id::text) into v_name from public.users u where u.id = auth.uid();
  v_name := coalesce(v_name, case when auth.uid() is null then 'system:' || coalesce(auth.role(), 'db') else 'user' end);
  perform set_config('app.bank_reason', btrim(p_reason), true); perform set_config('app.bank_actor', v_name, true);
  select count(*) filter (where c.candidate_period_id is not null and c.is_boundary), count(*) filter (where c.candidate_period_id is null) into v_boundary, v_noperiod
    from public.bank_period_candidates(p_account, p_days) c
   where v_svc or (select public.bank_global_admin()) or c.corporation_id = any (coalesce((select public.bank_allowed_corp_ids()), '{}'::uuid[]));
  with tgt as (select c.transaction_id id, c.corporation_id old_corp, c.candidate_store_id new_store, c.candidate_period_id pid,
                      public.store_corporation_on(c.candidate_store_id, c.txn_date) new_corp
                 from public.bank_period_candidates(p_account, p_days) c
                where c.candidate_period_id is not null and (p_include_boundary or not c.is_boundary)
                  and (v_svc or (select public.bank_global_admin()) or c.corporation_id = any (coalesce((select public.bank_allowed_corp_ids()), '{}'::uuid[])))
                  and public.bank_corp_ok(public.store_corporation_on(c.candidate_store_id, c.txn_date))),
       hist as (insert into public.bank_assignment_history (kind, action, account_id, transaction_id, before_values, after_values, reason, actor_id, actor_label)
                select 'transaction', 'assign', p_account, tgt.id, jsonb_build_object('store_id', null, 'corporation_id', tgt.old_corp),
                       jsonb_build_object('store_id', tgt.new_store, 'corporation_id', coalesce(tgt.new_corp, tgt.old_corp), 'period_id', tgt.pid),
                       btrim(p_reason), auth.uid(), v_name from tgt returning transaction_id),
       upd as (update public.bank_transactions t set store_id = tgt.new_store, corporation_id = coalesce(tgt.new_corp, t.corporation_id) from tgt where t.id = tgt.id returning t.id)
  select count(*) into v_n from upd;
  perform set_config('app.bank_reason', '', true); perform set_config('app.bank_actor', '', true);
  select count(*) into v_left from public.bank_transactions t where t.bank_account_id = p_account and t.store_id is null;
  -- 境界を含めて適用したとき、境界の明細（期間には入っているもの）も付いたので、「境界で見送った件数」は 0
  return jsonb_build_object('ok', true, 'account_id', p_account, 'applied', v_n,
                            'skipped_boundary', case when p_include_boundary then 0 else v_boundary end, 'skipped_no_period', v_noperiod,
                            'unassigned_remaining', v_left, 'include_boundary', p_include_boundary);
end $$;
revoke all on function public.bank_period_apply_core(uuid, text, boolean, integer) from public, anon, authenticated, service_role;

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

-- 取込の直後に毎日呼ぶ用（サービスロール専用）。期間のある全口座に、境界を除いて適用する。何度流しても同じ。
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
