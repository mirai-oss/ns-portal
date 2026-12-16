-- 3b の試験（本番で、適用 → この試験 → rollback の取り消し前提で流す。氏名・ID は書かず、条件で相手を選ぶ）
-- 使い方: 3b の本体SQLの "commit;" を外したものの後ろに、この中身を続けて流し、最後の rollback で全部取り消す。
create temp table _t(k text, v text) on commit drop;
create temp table _a(role text, id uuid) on commit drop;
create temp table _p(role text, id uuid) on commit drop;
-- 操作者: ①トーホーだけを扱う店長/チーム ②社長（マスター・全法人） ③2法人を扱う店長/チーム
insert into _a select 'toho_only', u.id from users u where u.is_active and u.role in ('TENCHO','TEAM') and not u.is_master
  and (select count(*) from user_corporations uc where uc.user_id = u.id and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)) = 1
  and exists (select 1 from user_corporations uc join corporations c on c.id = uc.corporation_id where uc.user_id = u.id and c.name = 'トーホー' and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)) limit 1;
insert into _a select 'master', u.id from users u where u.is_active and u.is_master and (select count(*) from user_corporations uc where uc.user_id = u.id and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)) >= 4 limit 1;
insert into _a select 'two_corps', u.id from users u where u.is_active and u.role in ('TENCHO','TEAM') and not u.is_master
  and (select count(*) from user_corporations uc where uc.user_id = u.id and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)) = 2 limit 1;
-- 対象の人（2026-11）: ①LiveGateだけ ②トーホーだけ ③両方 ④給与も契約も無い人
insert into _p select 'lg_only', sp.user_id from sf_payroll_sync sp where sp.year_month = '2026-11' group by sp.user_id
  having bool_and(sp.contract_id = 'sdm155v1') limit 1;
insert into _p select 'toho_only', sp.user_id from sf_payroll_sync sp where sp.year_month = '2026-11' group by sp.user_id
  having bool_and(sp.contract_id = 'sez093z1') limit 1;
insert into _p select 'both', sp.user_id from sf_payroll_sync sp where sp.year_month = '2026-11' group by sp.user_id
  having count(distinct sp.contract_id) = 2 limit 1;
insert into _p select 'none', u.id from users u where not exists (select 1 from sf_payroll_sync sp where sp.user_id = u.id)
  and not exists (select 1 from employee_smaregi_links l where l.user_id = u.id) limit 1;
insert into _t select 'actors', (select string_agg(role, ',' order by role) from _a);
insert into _t select 'people', (select string_agg(role, ',' order by role) from _p);

-- T1 補助関数
insert into _t select 'T1 lg_only の法人数', cardinality(payroll_person_corps((select id from _p where role='lg_only'), '2026-11'))::text;
insert into _t select 'T1 both の法人数', cardinality(payroll_person_corps((select id from _p where role='both'), '2026-11'))::text;
insert into _t select 'T1 none の法人数(月あり/なし)', cardinality(payroll_person_corps((select id from _p where role='none'), '2026-11'))::text;
insert into _t select 'T1 現金: 契約を足す(lg_only+トーホー契約)', cardinality(payroll_cash_corps((select id from _p where role='lg_only'), '2026-11', 'sez093z1'))::text;

-- T2 ログイン者の切り替え用
create or replace function pg_temp.as_user(p uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true), set_config('request.jwt.claim.sub', p::text, true) $$;
create or replace function pg_temp.try_gate(p_actor text, p_person text) returns text language plpgsql as $$
declare r jsonb;
begin
  perform pg_temp.as_user((select id from _a where role = p_actor));
  r := payroll_corp_gate_any(payroll_person_corps((select id from _p where role = p_person), '2026-11'), 'test.action', '2026-11');
  return 'passed';
exception when others then return 'blocked: ' || sqlerrm;
end $$;

-- 記録のみ（いまの状態）: 全員通る。扱えない操作は would_block が1行ずつ残る
insert into _t select 'T2 記録のみ toho_only→lg_only', pg_temp.try_gate('toho_only', 'lg_only');
insert into _t select 'T2 記録のみ toho_only→toho_only', pg_temp.try_gate('toho_only', 'toho_only');
insert into _t select 'T2 記録のみ would_block の行数(1が正)', (select count(*) from corp_activity_log where action = 'test.action.would_block')::text;
insert into _t select 'T2 would_block の中身は操作・法人・年月だけ', (select (detail ?& array['reason'])::text || '/' || (select count(*) from jsonb_object_keys(detail))::text from corp_activity_log where action = 'test.action.would_block' limit 1);

-- 止める（試験の中だけ切り替える）
create or replace function public.payroll_corp_guard_3b_enforce() returns boolean language sql stable set search_path = public as $$ select true $$;
insert into _t select 'T3 止める toho_only→lg_only(止まる)', pg_temp.try_gate('toho_only', 'lg_only');
insert into _t select 'T3 止める toho_only→toho_only(通る)', pg_temp.try_gate('toho_only', 'toho_only');
insert into _t select 'T3 止める toho_only→both(1つでも・通る)', pg_temp.try_gate('toho_only', 'both');
insert into _t select 'T3 止める two_corps→lg_only(通る)', pg_temp.try_gate('two_corps', 'lg_only');
insert into _t select 'T3 止める master→lg_only(通る)', pg_temp.try_gate('master', 'lg_only');
insert into _t select 'T3 止める master→none(法人が分からない・止まる)', pg_temp.try_gate('master', 'none');
-- サーバー・ログインなし
select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true);
do $$ declare r jsonb; begin
  begin r := payroll_corp_gate_any(payroll_person_corps((select id from _p where role='lg_only'), '2026-11'), 'test.action', '2026-11'); insert into _t values ('T3 ログインなし', 'passed(NG)');
  exception when others then insert into _t values ('T3 ログインなし', 'blocked: ' || sqlerrm); end;
end $$;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $$ declare r jsonb; begin
  r := payroll_corp_gate_any(payroll_person_corps((select id from _p where role='lg_only'), '2026-11'), 'test.action', '2026-11');
  insert into _t values ('T3 サーバー(操作者なし)', 'passed uid=' || coalesce(r ->> 'uid', 'null'));
end $$;
do $$ declare r jsonb; begin
  r := payroll_corp_gate_any(payroll_person_corps((select id from _p where role='lg_only'), '2026-11'), 'test.action', '2026-11', (select id from _a where role='toho_only'));
  insert into _t values ('T3 サーバー(操作者=toho_only)', 'passed(NG)');
exception when others then insert into _t values ('T3 サーバー(操作者=toho_only)', 'blocked: ' || sqlerrm); end $$;
select set_config('request.jwt.claims', '', true);

-- T4 入口を通した実呼び出し（元の関数に着いたかを、元の関数のエラーで確かめる）
select pg_temp.as_user((select id from _a where role = 'toho_only'));
do $$ begin perform cash_handoff_complete((select id from _p where role='lg_only'), '2026-11', 'sdm155v1'); insert into _t values ('T4 止める toho_only→lg_only 現金完了', 'passed(NG)');
  exception when others then insert into _t values ('T4 止める toho_only→lg_only 現金完了', 'blocked: ' || sqlerrm); end $$;
do $$ begin perform cash_handoff_complete((select id from _p where role='toho_only'), '1999-01', 'sez093z1'); insert into _t values ('T4 toho_only→toho_only 現金完了', 'passed(NG?)');
  exception when others then insert into _t values ('T4 toho_only→toho_only 現金完了(元の関数のエラーに着く)', 'blocked: ' || sqlerrm); end $$;
do $$ begin perform payroll_payment_change((select id from _p where role='lg_only'), '2026-11', 'cash', true, 'test');
  exception when others then insert into _t values ('T4 支払方法の変更 toho_only→lg_only', 'blocked: ' || sqlerrm); end $$;
do $$ begin perform payroll_bank_account_delete((select id from _p where role='lg_only'), 'test');
  exception when others then insert into _t values ('T4 口座の削除 toho_only→lg_only', 'blocked: ' || sqlerrm); end $$;
do $$ begin perform payroll_month_payment_correct((select id from _p where role='lg_only'), '2026-11', 'cash', 'test');
  exception when others then insert into _t values ('T4 月の訂正 toho_only→lg_only', 'blocked: ' || sqlerrm); end $$;
do $$ begin perform cash_handoff_cancel((select id from _p where role='lg_only'), '2026-11', 'sdm155v1', 'test');
  exception when others then insert into _t values ('T4 現金取消 toho_only→lg_only', 'blocked: ' || sqlerrm); end $$;
select set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true);

-- T5 実行権
insert into _t select 'T5 入口5本: anon不可/authenticated可/service可', (select string_agg(p.proname || '=' || has_function_privilege('anon', p.oid, 'execute')::text || '/' || has_function_privilege('authenticated', p.oid, 'execute')::text || '/' || has_function_privilege('service_role', p.oid, 'execute')::text, ' ' order by p.proname)
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('payroll_payment_change','payroll_bank_account_delete','payroll_month_payment_correct','cash_handoff_complete','cash_handoff_cancel'));
insert into _t select 'T5 __impl 5本と補助: anon・authenticated とも不可', (select string_agg(p.proname || '=' || (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))::text, ' ' order by p.proname)
  from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like '%\_\_impl' escape '\' and p.proname in ('payroll_payment_change__impl','payroll_bank_account_delete__impl','payroll_month_payment_correct__impl','cash_handoff_complete__impl','cash_handoff_cancel__impl') or p.proname in ('payroll_person_corps','payroll_cash_corps','payroll_corp_gate_any','payroll_corp_guard_3b_enforce')));

select jsonb_pretty(jsonb_object_agg(k, v)) from _t;
rollback;
