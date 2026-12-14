-- テスト（本番DB上で取引内・最後に全部取り消し）
begin;
-- 人と法人の所属: 足りない「自動で作る行」を、10分おきに自動で追加する（足すだけ・消さない）。
-- 目的: 段階2で鍵が入ったあと、入社・異動の直後に、その人の画面が空にならないようにする。
-- 追加しないもの: ①手動の行（source=manual）がある法人（本部が終了日を入れて閲覧停止にした法人など） ②無効な法人。
-- 消す・終了日を入れる操作は自動ではしない（毎朝のチェックが報告するだけ）。
-- 戻し: 2026-12-14_user_corporations_autoadd_ROLLBACK.sql

create table if not exists public.user_corporations_autoadd_log (
  id             bigserial primary key,
  added_at       timestamptz not null default now(),
  user_id        uuid not null,
  corporation_id uuid not null,
  source         text not null
);
alter table public.user_corporations_autoadd_log enable row level security;
revoke all on public.user_corporations_autoadd_log from anon, authenticated;
grant all on public.user_corporations_autoadd_log to service_role;
grant usage, select on sequence public.user_corporations_autoadd_log_id_seq to service_role;

-- 追加すべき行 = 有るべき所属 − 今有効な所属 − 追加してはいけないもの
create or replace view public.v_user_corporations_to_add with (security_invoker = true) as
select e.user_id, e.corporation_id, e.source, e.is_primary
from v_user_corporations_expected e
join corporations c on c.id = e.corporation_id and c.is_active
where not exists (select 1 from user_corporations uc where uc.user_id = e.user_id and uc.corporation_id = e.corporation_id
        and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date))
  and not exists (select 1 from user_corporations x where x.user_id = e.user_id and x.corporation_id = e.corporation_id and x.source = 'manual');
revoke all on public.v_user_corporations_to_add from anon, authenticated;
grant select on public.v_user_corporations_to_add to service_role;

create or replace function public.user_corporations_autoadd() returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; r record;
begin
  for r in select * from v_user_corporations_to_add loop
    insert into user_corporations (user_id, corporation_id, corp_role, is_primary, valid_from, source)
    select r.user_id, r.corporation_id, u.role,
           (r.is_primary and not exists (select 1 from user_corporations p where p.user_id = r.user_id and p.is_primary and p.valid_to is null)),
           current_date, r.source
      from users u where u.id = r.user_id
    on conflict (user_id, corporation_id, valid_from) do nothing;
    if found then
      insert into user_corporations_autoadd_log (user_id, corporation_id, source) values (r.user_id, r.corporation_id, r.source);
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke all on function public.user_corporations_autoadd() from public, anon, authenticated;
grant execute on function public.user_corporations_autoadd() to service_role;

-- 毎朝のチェックの「足りない」も、追加してはいけないものを数えない（手動で閲覧停止にした法人を毎朝警告しない）
create or replace function public.user_corporations_check(p_notify boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_missing uuid[]; v_extra uuid[]; v_noRow uuid[]; v_inactive uuid[];
  m int; x int; r int; i int; v_msg text := ''; v_detail jsonb;
begin
  select coalesce(array_agg(distinct t.user_id), '{}') into v_missing from v_user_corporations_to_add t;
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
  if m > 0 then v_msg := v_msg || E'\n・法人の所属が足りないのに、自動追加できなかった人: ' || m || '名'; end if;
  if x > 0 then v_msg := v_msg || E'\n・自動で入れた所属が、今の所属店舗・契約と合わなくなった人: ' || x || '名（異動など。終了日は自動では入れません）'; end if;
  if r > 0 then v_msg := v_msg || E'\n・在職なのに、有効な法人の所属が1つも無い人: ' || r || '名'; end if;
  if i > 0 then v_msg := v_msg || E'\n・退職（無効）なのに、法人の所属が残っている人: ' || i || '名'; end if;
  if v_msg <> '' and p_notify then
    perform notify_route_send('slack', 'hq.jinji', '⚠️ 人と法人の所属の差分チェック（毎朝）' || v_msg
      || E'\n足りない所属は10分おきに自動で追加されます。それ以外は自動では直しません。AI担当（経営ダッシュボード担当）に連絡してください。解消されるまで毎朝お知らせします。');
  end if;
  return jsonb_build_object('missing', m, 'extra', x, 'no_row', r, 'inactive', i);
end $$;

select cron.schedule('user-corporations-autoadd', '*/10 * * * *', $cmd$select public.user_corporations_autoadd()$cmd$);


create temp table res(k text, v text);
insert into res select 'now_added', public.user_corporations_autoadd()::text;
insert into res select 'now_check', public.user_corporations_check(false)::text;
insert into res select 'cron_registered', count(*)::text from cron.job where jobname='user-corporations-autoadd';
do $$
declare u1 uuid; c1 uuid; n int; row_src text;
begin
  -- ①所属を1つ消す→自動追加で戻る・もう一度は0
  select user_id, corporation_id into u1, c1 from user_corporations where source='auto_store' and valid_to is null and is_primary limit 1;
  delete from user_corporations where user_id=u1 and corporation_id=c1;
  insert into res select 'deleted_check', public.user_corporations_check(false)::text;
  n := public.user_corporations_autoadd(); insert into res values ('autoadd_after_delete', n::text);
  insert into res select 'restored_is_primary', is_primary::text from user_corporations where user_id=u1 and corporation_id=c1 and valid_to is null;
  insert into res values ('autoadd_second_run', public.user_corporations_autoadd()::text);
  insert into res select 'check_after_restore', public.user_corporations_check(false)::text;
  -- ②手動で閲覧停止（終了日あり）にした法人は、自動で戻さない・毎朝も警告しない
  delete from user_corporations where user_id=u1 and corporation_id=c1;
  insert into user_corporations(user_id, corporation_id, source, valid_from, valid_to) values (u1, c1, 'manual', date '2001-01-01', current_date - 1);
  insert into res values ('autoadd_with_manual_closure', public.user_corporations_autoadd()::text);
  insert into res select 'check_with_manual_closure', public.user_corporations_check(false)::text;
  -- ③無効な法人には追加しない
  delete from user_corporations where user_id=u1 and corporation_id=c1;
  update corporations set is_active=false where id=c1;
  insert into res values ('autoadd_inactive_corp', public.user_corporations_autoadd()::text);
end $$;
insert into res select 'autoadd_log_rows', count(*)::text from user_corporations_autoadd_log;
select k, v from res order by k;

rollback;
