-- 人と法人の所属（user_corporations）の毎朝の差分チェック。
-- 「所属店舗・スマレジ契約・本部」から計算した有るべき所属（v_user_corporations_expected）と、表の中身を比べる。
-- 直さない（報告だけ）。手動の行（source=manual）は比べない。通知は件数だけ（名前は出さない）→ Slack #本部-人事・入社。
-- 戻し: 2026-12-14_user_corporations_daily_check_ROLLBACK.sql
begin;

create table if not exists public.user_corporations_check_log (
  id          bigserial primary key,
  ran_at      timestamptz not null default now(),
  missing_n   int not null,      -- 有るべきなのに表に無い
  extra_n     int not null,      -- 自動で入れた行なのに、有るべき所属に無い（異動・退職など）
  no_row_n    int not null,      -- 在職なのに有効な所属が1つも無い
  inactive_n  int not null,      -- 退職（無効）なのに、有効な所属が残っている
  detail      jsonb not null default '{}'::jsonb
);
alter table public.user_corporations_check_log enable row level security;
revoke all on public.user_corporations_check_log from anon, authenticated;
grant all on public.user_corporations_check_log to service_role;
grant usage, select on sequence public.user_corporations_check_log_id_seq to service_role;

create or replace function public.user_corporations_check(p_notify boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_missing uuid[]; v_extra uuid[]; v_noRow uuid[]; v_inactive uuid[];
  m int; x int; r int; i int; v_msg text := ''; v_detail jsonb;
begin
  select coalesce(array_agg(distinct e.user_id), '{}') into v_missing
    from v_user_corporations_expected e
   where not exists (select 1 from user_corporations uc where uc.user_id = e.user_id and uc.corporation_id = e.corporation_id
         and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date));
  select coalesce(array_agg(distinct uc.user_id), '{}') into v_extra
    from user_corporations uc join users u on u.id = uc.user_id
   where uc.source like 'auto_%' and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)
     and coalesce(u.is_active, true)
     and not exists (select 1 from v_user_corporations_expected e where e.user_id = uc.user_id and e.corporation_id = uc.corporation_id);
  select coalesce(array_agg(u.id), '{}') into v_noRow
    from users u where coalesce(u.is_active, true)
     and not exists (select 1 from user_corporations uc where uc.user_id = u.id and uc.valid_from <= current_date
         and (uc.valid_to is null or uc.valid_to >= current_date));
  select coalesce(array_agg(distinct uc.user_id), '{}') into v_inactive
    from user_corporations uc join users u on u.id = uc.user_id
   where not coalesce(u.is_active, true) and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date);
  m := cardinality(v_missing); x := cardinality(v_extra); r := cardinality(v_noRow); i := cardinality(v_inactive);
  v_detail := jsonb_build_object('missing', to_jsonb(v_missing), 'extra', to_jsonb(v_extra), 'no_row', to_jsonb(v_noRow), 'inactive', to_jsonb(v_inactive));
  insert into user_corporations_check_log (missing_n, extra_n, no_row_n, inactive_n, detail) values (m, x, r, i, v_detail);
  if m > 0 then v_msg := v_msg || E'\n・所属店舗やスマレジ契約から見ると、法人の所属が足りない人: ' || m || '名（新しい入社・異動など）'; end if;
  if x > 0 then v_msg := v_msg || E'\n・自動で入れた所属が、今の所属店舗・契約と合わなくなった人: ' || x || '名（異動など）'; end if;
  if r > 0 then v_msg := v_msg || E'\n・在職なのに、有効な法人の所属が1つも無い人: ' || r || '名'; end if;
  if i > 0 then v_msg := v_msg || E'\n・退職（無効）なのに、法人の所属が残っている人: ' || i || '名'; end if;
  if v_msg <> '' and p_notify then
    perform notify_route_send('slack', 'hq.jinji', '⚠️ 人と法人の所属の差分チェック（毎朝）' || v_msg
      || E'\n自動では直しません。AI担当（経営ダッシュボード担当）に連絡してください。解消されるまで毎朝お知らせします。');
  end if;
  return jsonb_build_object('missing', m, 'extra', x, 'no_row', r, 'inactive', i);
end $$;
revoke all on function public.user_corporations_check(boolean) from public, anon, authenticated;
grant execute on function public.user_corporations_check(boolean) to service_role;

-- 毎朝 8:35（日本時間）= 23:35 UTC
select cron.schedule('user-corporations-check', '35 23 * * *', $cmd$select public.user_corporations_check(true)$cmd$);

commit;
