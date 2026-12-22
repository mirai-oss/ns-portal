-- 売上の下書き（運営会社が切り替わった店・発行の知らせから作ったもの）の MF登録に合わせて、入金予定表（ar_receivables）の行を作る・直す・外す。
-- 目的: 今の「入金の突き合わせ」（invoice-payment-scan）は、ar_receivables のうち mf_journal_id が入っている行（かつ予定額>0・入金済みでない行）だけを見る。
-- ① MF登録（mf_journal_id が入った）: 行がなければ1行つくる（相手=N-Style・法人=売上側の会社・予定額=請求書の金額・期日=精算書の振込予定日・MF伝票つき・linked_invoice_id=その請求書）。
-- ② 仕訳を外して登録し直した（mf_journal_id が別の値に変わった）: 既にある行の mf_journal_id・mf_journal_number・mf_journal_created_at を新しい値に更新する（古い伝票のまま突き合わせが進まないように）。
-- ③ 請求書が取消（invoice_status='cancelled'）になった・仕訳を外した（mf_journal_id が null）: 行のMF伝票を空にして status を 'manual_review'（今ある値）にする＝突き合わせの対象から外れ、「まだ仕訳を作っていない入金予定」(status=pending)にも数えられない。入金(ar_deposits)が既にある行は触らない。登録し直したら、manual_review のものだけ pending に戻す。
-- 対象は source_table='seisan_sales_issue' の行だけ（ほかの売上入金の行は一切触らない）。journal_draft に ar_plan がある売上だけが対象。失敗しても請求書の更新は止めない（警告だけ）。
-- 下書きの時点では作らない（作ると売上入金の画面に「まだMF仕訳を作っていない入金予定」と出て、「仕訳を作成」で二重の仕訳を作れてしまうため）。
-- 戻し方: 3_戻し用.sql
begin;
create or replace function public.invoice_sales_ar_row() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare p jsonb := new.journal_draft->'ar_plan'; v_store uuid; v_corp uuid; v_exp date;
begin
  begin
    -- ③ 取消・仕訳を外した: 行を突き合わせの対象から外す（入金済みの行は触らない）
    if new.invoice_status = 'cancelled' or new.mf_journal_id is null then
      update public.ar_receivables a set status = 'manual_review', mf_journal_id = null, mf_journal_number = null, mf_journal_created_at = null, updated_at = now()
       where a.linked_invoice_id = new.id and a.source_table = 'seisan_sales_issue'
         and not exists (select 1 from public.ar_deposits d where d.receivable_id = a.id);
      return new;
    end if;
    -- ② 既にある行: 新しい伝票に更新（manual_review だった行は pending に戻す。入金済み・照合済みの status は変えない）
    if exists (select 1 from public.ar_receivables where linked_invoice_id = new.id and source_table = 'seisan_sales_issue') then
      update public.ar_receivables a set mf_journal_id = new.mf_journal_id, mf_journal_number = new.mf_journal_number::text, mf_journal_created_at = coalesce(new.mf_journal_created_at, now()),
             status = case when a.status = 'manual_review' then 'pending' else a.status end, updated_at = now()
       where a.linked_invoice_id = new.id and a.source_table = 'seisan_sales_issue';
      return new;
    end if;
    -- ① 行がなければ1行つくる（linked_invoice_id が別の源の行にあるときは作らない）
    if exists (select 1 from public.ar_receivables where linked_invoice_id = new.id) then return new; end if;
    v_corp := nullif(p->>'corporation_id','')::uuid;
    v_store := nullif(p->>'store_id','')::uuid;
    v_exp := nullif(p->>'expected_date','')::date;
    insert into public.ar_receivables (source_name, source_table, source_ref_id, year_month, store_id, is_common_cost, corporation_id,
        gross_amount, fee_amount, expected_amount, expected_date, status, note, linked_invoice_id, mf_journal_id, mf_journal_number, mf_journal_created_at)
      values (coalesce(p->>'source_name','株式会社N-Style'), 'seisan_sales_issue', new.id, p->>'year_month', v_store, false, v_corp,
        new.amount, 0, new.amount, v_exp, 'pending', '精算書の売上（運営会社の切り替え）。売上の請求書と連動。この行から仕訳は作らない（MF登録済み）', new.id, new.mf_journal_id, new.mf_journal_number::text, coalesce(new.mf_journal_created_at, now()));
  exception when others then
    raise warning 'invoice_sales_ar_row: % （請求書 %）', sqlerrm, new.id;
  end;
  return new;
end $$;
revoke all on function public.invoice_sales_ar_row() from public, anon, authenticated;

drop trigger if exists trg_invoice_sales_ar_row on public.invoices;
create trigger trg_invoice_sales_ar_row after update of mf_journal_id, invoice_status on public.invoices
  for each row
  when (new.journal_draft->>'kind' = 'sales_deposit' and new.journal_draft ? 'ar_plan'
        and (old.mf_journal_id is distinct from new.mf_journal_id or old.invoice_status is distinct from new.invoice_status))
  execute function public.invoice_sales_ar_row();
commit;
