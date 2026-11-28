-- 段階8（2026-11-28_bank_ledger_stage8_periods.sql）の取り消し。状態: 下書き（未適用）
-- 次のどれかがあると、何も消さずに止まる:
--   ・口座と店舗の紐付けの期間（bank_account_store_periods）・その変更履歴が 1 件でもある
--   ・置き換えの記録（bank_legacy_supersede）が 1 件でもある／match_status が superseded の明細がある／履歴に supersede の記録がある
-- 戻すもの: bank_tx_guard（段階1の定義）・bank_deposit_daily（段階6の定義）・bank_legacy_plan（段階4の定義）・match_status と event_kind の check 制約。
-- ※ 段階8で付けた店舗・法人の紐付け（bank_assignment_history）は、期間の記録が無ければ（＝期間を足していない）関係ない。期間を足して適用した場合は止まる（先に紐付けの取り消しと、期間の扱いを決める）。
do $$
declare n bigint := 0; h bigint := 0; s bigint := 0; x bigint := 0; e bigint := 0;
begin
  if to_regclass('public.bank_account_store_periods') is not null then select count(*) into n from public.bank_account_store_periods; end if;
  if to_regclass('public.bank_account_store_period_history') is not null then select count(*) into h from public.bank_account_store_period_history; end if;
  if to_regclass('public.bank_legacy_supersede') is not null then select count(*) into s from public.bank_legacy_supersede; end if;
  select count(*) into x from public.bank_transactions where match_status = 'superseded';
  select count(*) into e from public.bank_transaction_events where event_kind = 'supersede';
  if n + h > 0 then raise exception '口座と店舗の紐付けの期間に % 件・変更履歴に % 件のデータが入っています。取り消しを中止しました', n, h; end if;
  if s + x + e > 0 then raise exception '置き換えの記録 % 件・置き換え済みの明細 % 件・履歴 % 件があります。取り消しを中止しました', s, x, e; end if;
end $$;
-- 関数を段階7までの定義に戻す（先に戻す。新しい表を参照するのは新しい版だけ）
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
       and not exists (select 1 from public.bank_legacy_links k where k.kind = 'paired' and k.transaction_id = t.id);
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
     where t.counts_as_sales_deposit and t.store_id is not null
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
    if new.match_status is distinct from old.match_status and not (old.match_status = 'legacy_pending' and new.match_status = 'verified') then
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
drop trigger if exists bank_account_period_guard_trg on public.bank_accounts;
drop trigger if exists bank_tx_insert_guard_trg on public.bank_transactions;
drop function if exists public.bank_legacy_supersede_run(uuid, uuid, text, boolean);
drop function if exists public.bank_period_apply_all(text, integer);
drop function if exists public.bank_period_apply(uuid, text, boolean, integer);
drop function if exists public.bank_period_apply_core(uuid, text, boolean, integer);
drop function if exists public.bank_period_preview(uuid, integer);
drop function if exists public.bank_period_candidates(uuid, integer);
drop function if exists public.bank_period_history(uuid, uuid);
drop function if exists public.bank_period_list(uuid);
drop function if exists public.bank_period_correct(uuid, date, date, text);
drop function if exists public.bank_period_end(uuid, date, text);
drop function if exists public.bank_period_add(uuid, uuid, date, date, text);
drop table if exists public.bank_account_store_period_history;
drop table if exists public.bank_account_store_periods;
drop table if exists public.bank_legacy_supersede;
drop function if exists public.bank_period_guard();
drop function if exists public.bank_period_hist_guard();
drop function if exists public.bank_account_period_guard();
drop function if exists public.bank_legacy_supersede_check();
drop function if exists public.bank_tx_insert_guard();
alter table public.bank_transactions drop constraint if exists bank_tx_match_status_check;
alter table public.bank_transactions drop constraint if exists bank_transactions_match_status_check;
alter table public.bank_transactions add constraint bank_transactions_match_status_check check (match_status in ('new', 'legacy_pending', 'verified', 'held'));
alter table public.bank_transaction_events drop constraint if exists bank_tx_events_kind_check;
alter table public.bank_transaction_events drop constraint if exists bank_transaction_events_event_kind_check;
alter table public.bank_transaction_events add constraint bank_transaction_events_event_kind_check
  check (event_kind in ('update', 'correct', 'adopt_legacy', 'hold', 'release', 'confirm', 'unconfirm', 'assign_store'));
