-- 3c の試験（本番で流し、最後に rollback で全部取り消す）: 役割のある人（社長・本部・店長・チーム）全員について、適用前と適用後の一覧の行数を比べる。
-- 氏名・IDは出さない（役割と、扱える会社の頭文字だけ）。差が出た行だけを出力する。サーバー（ログインなし）は絞られないことも確かめる。
begin;
create temp table _a on commit drop as select row_number() over (order by (case when u.is_master then 0 when u.role='CEO' then 1 when u.role='HQ' then 2 when u.role='TENCHO' then 3 else 4 end), u.id) n, u.id, u.role, u.is_master,
  (select string_agg(left(c.name,3), '+' order by c.name) from user_corporations uc join corporations c on c.id=uc.corporation_id where uc.user_id=u.id and uc.valid_from<=current_date and (uc.valid_to is null or uc.valid_to>=current_date)) corps
  from users u where u.is_active and (u.is_master or u.role in ('CEO','HQ','TENCHO','TEAM'));
create temp table _m(phase text, n int, ym text, fn text, rows int) on commit drop;
create or replace function pg_temp.measure(p_phase text) returns void language plpgsql as $$
declare a record; ym text; x int; j jsonb; hu int; hp int;
begin
  foreach ym in array array['2026-11','2026-12'] loop
    for a in select * from _a order by n loop
      perform set_config('request.jwt.claims', json_build_object('sub', a.id, 'role', 'authenticated')::text, true);
      perform set_config('request.jwt.claim.sub', a.id::text, true);
      select count(*) into x from cash_handoff_targets_raw(ym); insert into _m values (p_phase, a.n, ym, 'targets_raw', x);
      begin select count(*) into x from cash_handoff_targets(ym); insert into _m values (p_phase, a.n, ym, 'targets', x); exception when others then insert into _m values (p_phase, a.n, ym, 'targets', -1); end;
      begin j := cash_handoff_wage_holds(ym); insert into _m values (p_phase, a.n, ym, 'holds_user', jsonb_array_length(j->'hold_user_ids')); insert into _m values (p_phase, a.n, ym, 'holds_pair', jsonb_array_length(j->'hold_pairs')); insert into _m values (p_phase, a.n, ym, 'holds_stop', jsonb_array_length(j->'stop_contract_ids')); exception when others then insert into _m values (p_phase, a.n, ym, 'holds_user', -1); end;
      begin select count(*) into x from payroll_month_methods(ym); insert into _m values (p_phase, a.n, ym, 'month_methods', x); exception when others then insert into _m values (p_phase, a.n, ym, 'month_methods', -1); end;
      begin select count(*) into x from payroll_corp_users(ym, (select id from corporations where name='LiveGate')); insert into _m values (p_phase, a.n, ym, 'corp_users_LG', x); exception when others then insert into _m values (p_phase, a.n, ym, 'corp_users_LG', -1); end;
      begin select count(*) into x from payroll_corp_users(ym, (select id from corporations where name='トーホー')); insert into _m values (p_phase, a.n, ym, 'corp_users_TH', x); exception when others then insert into _m values (p_phase, a.n, ym, 'corp_users_TH', -1); end;
    end loop;
  end loop;
  perform set_config('request.jwt.claims','',true); perform set_config('request.jwt.claim.sub','',true);
end $$;
select pg_temp.measure('before');
-- 24番 D① 第3段階 3c（一覧の絞り込み）: 自分が扱える会社の人だけ返す  2026-12-16 担当D  ※下書き・未適用（司令塔の確認 → 社長の OK の後に適用）
-- 対象（4本を変える。引数・戻り値・実行権は同じ。画面の変更なし）:
--   cash_handoff_targets_raw（現金手渡しの対象・cash_handoff_targets はこれを呼ぶので自然に絞られる）／cash_handoff_wage_holds／payroll_month_methods／payroll_corp_users
-- 変えない2本: payroll_monthly_user_ids（マスターだけ）／payroll_month_payment_status（本部・社長・マスターだけ・1人ずつ）。
--   どちらも呼べるのは4法人すべてを扱える人だけで、いま絞っても誰の見え方も変わらないため。会社を限った本部の人ができたときに、あらためて絞る。
-- 方式: 元の関数を __impl に改名（画面・匿名から呼べない）→ 同じ名前・引数・戻り値の入口が、元の結果を「自分が扱える会社の人」に絞って返す。元の中身は無変更。
-- 絞り方は 3b と同じ決まり: 「その人のその月の給与の会社（＋現金手渡しは記録の契約の会社）のうち、1つでも操作者が扱えれば見せる」。
--   会社が分からない行は、見せる（判断できないものを隠さない）。ログインなし（サーバー・自動処理）は絞らない。
-- ・cash_handoff_wage_holds の stop_contract_ids（会社単位の「止め」）は絞らない: 止めの表示を隠すと、止まっている会社の現金手渡しが画面で通ってしまうため。
-- ・payroll_corp_users は、ログイン中の人が、指定の会社を扱えないときは空を返す（エラーにしない＝呼び出し元の関数を壊さない）。
-- ・記録は残さない（一覧は読み取りで、読み取り専用の呼び出しでも動くようにするため）。
begin;

-- 1) 補助
create or replace function public.payroll_actor_corps() returns uuid[] language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then null
              else coalesce(array(select uc.corporation_id from public.user_corporations uc where uc.user_id = auth.uid()
                                   and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)), '{}'::uuid[]) end $$;
revoke all on function public.payroll_actor_corps() from public, anon, authenticated;
grant execute on function public.payroll_actor_corps() to service_role;

create or replace function public.payroll_actor_sees_person(p_user uuid, p_ym text) returns boolean language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then true
              when cardinality(public.payroll_person_corps(p_user, p_ym)) = 0 then true
              else public.payroll_person_corps(p_user, p_ym) && public.payroll_actor_corps() end $$;
revoke all on function public.payroll_actor_sees_person(uuid, text) from public, anon, authenticated;
grant execute on function public.payroll_actor_sees_person(uuid, text) to service_role;

create or replace function public.payroll_actor_sees_cash_row(p_user uuid, p_ym text, p_contract text) returns boolean language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then true
              when cardinality(public.payroll_cash_corps(p_user, p_ym, p_contract)) = 0 then true
              else public.payroll_cash_corps(p_user, p_ym, p_contract) && public.payroll_actor_corps() end $$;
revoke all on function public.payroll_actor_sees_cash_row(uuid, text, text) from public, anon, authenticated;
grant execute on function public.payroll_actor_sees_cash_row(uuid, text, text) to service_role;

-- 2) 元の関数を改名して画面から隠す
alter function public.cash_handoff_targets_raw(text) rename to cash_handoff_targets_raw__impl;
revoke all on function public.cash_handoff_targets_raw__impl(text) from public, anon, authenticated;
alter function public.cash_handoff_wage_holds(text) rename to cash_handoff_wage_holds__impl;
revoke all on function public.cash_handoff_wage_holds__impl(text) from public, anon, authenticated;
alter function public.payroll_month_methods(text) rename to payroll_month_methods__impl;
revoke all on function public.payroll_month_methods__impl(text) from public, anon, authenticated;
alter function public.payroll_corp_users(text, uuid) rename to payroll_corp_users__impl;
revoke all on function public.payroll_corp_users__impl(text, uuid) from public, anon, authenticated;

-- 3) 入口（同じ名前・同じ引数・同じ戻り値・同じ性質）
create or replace function public.cash_handoff_targets_raw(p_year_month text)
returns table(user_id uuid, name text, store_id uuid, amount numeric, is_active boolean, contract_id text, corp_name text)
language sql volatile security definer set search_path = public as $$
  select r.user_id, r.name, r.store_id, r.amount, r.is_active, r.contract_id, r.corp_name
    from public.cash_handoff_targets_raw__impl(p_year_month) r
   where public.payroll_actor_sees_cash_row(r.user_id, p_year_month, r.contract_id) $$;

create or replace function public.cash_handoff_wage_holds(p_year_month text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r jsonb;
begin
  r := public.cash_handoff_wage_holds__impl(p_year_month);
  if auth.uid() is null then return r; end if;
  return jsonb_set(jsonb_set(r, '{hold_user_ids}',
           coalesce((select jsonb_agg(x) from jsonb_array_elements(coalesce(r -> 'hold_user_ids', '[]'::jsonb)) x where public.payroll_actor_sees_person((x #>> '{}')::uuid, p_year_month)), '[]'::jsonb)),
           '{hold_pairs}',
           coalesce((select jsonb_agg(h) from jsonb_array_elements(coalesce(r -> 'hold_pairs', '[]'::jsonb)) h where public.payroll_actor_sees_cash_row((h ->> 'user_id')::uuid, p_year_month, h ->> 'contract_id')), '[]'::jsonb));
end $$;

create or replace function public.payroll_month_methods(p_year_month text)
returns table(user_id uuid, method text, status text)
language sql stable security definer set search_path = public as $$
  select m.user_id, m.method, m.status from public.payroll_month_methods__impl(p_year_month) m
   where public.payroll_actor_sees_person(m.user_id, p_year_month) $$;

create or replace function public.payroll_corp_users(p_ym text, p_corp uuid)
returns table(user_id uuid)
language sql stable security definer set search_path = public as $$
  select u.user_id from public.payroll_corp_users__impl(p_ym, p_corp) u
   where auth.uid() is null or p_corp = any(public.payroll_actor_corps()) $$;

-- 4) 実行権: 元の関数と同じ
revoke all on function public.cash_handoff_targets_raw(text) from public, anon;
grant execute on function public.cash_handoff_targets_raw(text) to authenticated, service_role;
revoke all on function public.cash_handoff_wage_holds(text) from public, anon;
grant execute on function public.cash_handoff_wage_holds(text) to authenticated, service_role;
revoke all on function public.payroll_month_methods(text) from public, anon;
grant execute on function public.payroll_month_methods(text) to authenticated, service_role;
revoke all on function public.payroll_corp_users(text, uuid) from public, anon;
grant execute on function public.payroll_corp_users(text, uuid) to authenticated, service_role;


select pg_temp.measure('after');
-- サーバー（ログインなし・サービス）は絞られない
select set_config('request.jwt.claims','{"role":"service_role"}',true);
create temp table _s(k text, v int) on commit drop;
insert into _s select 'server targets_raw 2026-11 (impl は権限エラーのため0でよい)', 0;
insert into _s select 'server payroll_corp_users LG', count(*)::int from payroll_corp_users('2026-11', (select id from corporations where name='LiveGate'));
insert into _s select 'server payroll_corp_users TH', count(*)::int from payroll_corp_users('2026-11', (select id from corporations where name='トーホー'));
select set_config('request.jwt.claims','',true);
select jsonb_build_object(
 'diff', (select jsonb_agg(jsonb_build_object('n', b.n, 'role', case when a.is_master then 'マスター' else a.role end, 'corps', a.corps, 'ym', b.ym, 'fn', b.fn, 'before', b.rows, 'after', af.rows) order by b.ym, b.n, b.fn)
          from _m b join _m af on af.phase='after' and af.n=b.n and af.ym=b.ym and af.fn=b.fn join _a a on a.n=b.n where b.phase='before' and b.rows is distinct from af.rows),
 'compared', (select count(*) from _m where phase='before'),
 'server', (select jsonb_object_agg(k, v) from _s))::text as r;
rollback;
