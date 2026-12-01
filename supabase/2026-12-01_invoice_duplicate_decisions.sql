-- 2026-12-01（担当C）二重の疑いを「別の請求（二重ではない）」と判断した記録。
-- 画面（invoices.html の dup*）が読み書きする。請求書の権限（invoice_can_access）がある人だけ。
create table if not exists public.invoice_duplicate_decisions (
  pair_key        text primary key,                 -- 2件のIDを並べ替えて「|」でつないだもの
  kind            text not null,                    -- invoice / receivable / sales / sales_ar
  decision        text not null default 'separate' check (decision in ('separate')),
  decided_by      uuid default auth.uid(),
  decided_by_name text,
  decided_at      timestamptz not null default now()
);
alter table public.invoice_duplicate_decisions enable row level security;
revoke all on public.invoice_duplicate_decisions from anon, authenticated;
grant select, insert, delete on public.invoice_duplicate_decisions to authenticated;
drop policy if exists inv_dup_decisions_rw on public.invoice_duplicate_decisions;
create policy inv_dup_decisions_rw on public.invoice_duplicate_decisions
  for all to authenticated using (public.invoice_can_access()) with check (public.invoice_can_access());
