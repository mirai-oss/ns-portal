-- 24番: 店舗の「賃貸借契約法人」を、期間つきで別に持つ（運営法人 store_corporation_periods とは別）
-- 【下書き・未適用】本番へ入れる前に、社長のOK＋担当Aの確認＋ begin; … rollback; での予行が必要。
-- 決まり16: ①期間つき ②法人の印（corporation_id）あり ③どの画面で使うかを設計書§9に記載 ④別々に切り離せる
begin;

create table public.store_lease_corporation_periods (
  id             uuid primary key default gen_random_uuid(),
  store_id       uuid not null references public.stores(id),
  corporation_id uuid not null references public.corporations(id),   -- 法人の印（賃貸借契約書の名義の法人）
  valid_from     date not null,
  valid_to       date,                                               -- 空＝いまも有効
  note           text,
  created_at     timestamptz not null default now(),
  created_by     uuid,
  constraint store_lease_periods_range_ck check (valid_to is null or valid_to >= valid_from)
);
create index store_lease_periods_store_idx on public.store_lease_corporation_periods (store_id, valid_from);
create index store_lease_periods_corp_idx  on public.store_lease_corporation_periods (corporation_id);

-- 履歴は消せない・店舗/法人/開始日は変えられない・期間は重ならない（運営法人の履歴と同じ決まり）
create or replace function public.store_lease_periods_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception '賃貸借契約法人の履歴は削除できません（終了日を入れて、新しい期間を足します）'; end if;
  if tg_op = 'UPDATE' and (new.store_id is distinct from old.store_id or new.corporation_id is distinct from old.corporation_id or new.valid_from is distinct from old.valid_from) then
    raise exception '賃貸借契約法人の履歴の店舗・法人・開始日は変更できません（終了日だけ入れられます）';
  end if;
  if exists (select 1 from public.store_lease_corporation_periods p where p.store_id = new.store_id and p.id <> new.id
              and p.valid_from <= coalesce(new.valid_to, date '9999-12-31') and coalesce(p.valid_to, date '9999-12-31') >= new.valid_from) then
    raise exception '同じ店舗の賃貸借契約法人の期間が重なります';
  end if;
  return new;
end $$;
create trigger store_lease_periods_guard_trg before insert or update or delete on public.store_lease_corporation_periods
  for each row execute function public.store_lease_periods_guard();

-- その日の賃貸借契約法人（無ければ null。運営法人のように店舗マスターへは戻らない）
create or replace function public.store_lease_corporation_on(p_store uuid, p_date date) returns uuid
language sql stable security definer set search_path to 'public' as $$
  -- 呼んだ人の確認（司令塔の指摘 12/15）: 台帳の管理者か、サーバー（service_role）だけに返す。それ以外（アルバイト等）は null
  select p.corporation_id from public.store_lease_corporation_periods p
   where (public.bank_ledger_admin() or coalesce(auth.role(), '') = 'service_role')
     and p.store_id = p_store and p.valid_from <= p_date and (p.valid_to is null or p.valid_to >= p_date)
   order by p.valid_from desc limit 1
$$;

-- 権限: RLSを付け、画面からは「読むだけ」。書き込みは管理者用の関数経由（運営法人と同じ作り）。PUBLIC/anon には何も渡さない
alter table public.store_lease_corporation_periods enable row level security;
create policy store_lease_periods_read on public.store_lease_corporation_periods for select to authenticated
  using (public.bank_ledger_admin() and public.bank_corp_ok(corporation_id));   -- ※見える範囲（運営法人と賃貸借法人の両方）は、担当Aの鍵の設計に合わせて後で広げる
revoke all on public.store_lease_corporation_periods from public, anon, authenticated;
grant select on public.store_lease_corporation_periods to authenticated;
revoke all on function public.store_lease_periods_guard() from public, anon, authenticated;
revoke all on function public.store_lease_corporation_on(uuid, date) from public, anon;
grant execute on function public.store_lease_corporation_on(uuid, date) to authenticated, service_role;

-- 変更の関数（全法人の管理者だけ。理由が必須。いまの期間を閉じて、新しい期間を足す）
create or replace function public.store_lease_corporation_change(p_store uuid, p_corp uuid, p_from date, p_reason text) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare v_cur public.store_lease_corporation_periods%rowtype;
begin
  if not (public.bank_global_admin() and public.bank_write_ok()) then raise exception '権限がありません（賃貸借契約法人の変更は、全法人の管理者だけ）'; end if;
  if coalesce(btrim(p_reason), '') = '' then raise exception '理由が必要です'; end if;
  select * into v_cur from public.store_lease_corporation_periods where store_id = p_store and valid_to is null order by valid_from desc limit 1;
  if found then
    if p_from <= v_cur.valid_from then raise exception '新しい開始日は、いまの期間の開始日（%）より後にしてください', v_cur.valid_from; end if;
    update public.store_lease_corporation_periods set valid_to = p_from - 1 where id = v_cur.id;
  end if;
  insert into public.store_lease_corporation_periods (store_id, corporation_id, valid_from, note, created_by) values (p_store, p_corp, p_from, btrim(p_reason), auth.uid());
  return jsonb_build_object('ok', true, 'store_id', p_store, 'corporation_id', p_corp, 'valid_from', p_from);
end $$;
revoke all on function public.store_lease_corporation_change(uuid, uuid, date, text) from public, anon;
grant execute on function public.store_lease_corporation_change(uuid, uuid, date, text) to authenticated;

-- 初期データ: 黒霧屋 新横浜の賃貸借契約法人 = N-Style（社長確認 12/15「最初から」＝開始日は 2000-01-01 扱い）。他店は今回は登録しない
insert into public.store_lease_corporation_periods (store_id, corporation_id, valid_from, note)
values ('1cbb4844-8583-494d-bbbc-d4f68a4a13fb', 'a8754755-622d-4954-b34c-40ee9442bd27', date '2000-01-01', '賃貸借契約書の名義=N-Style（社長確認 12/15・24番。最初から）');

commit;
