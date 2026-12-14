-- 影の比較テスト（雛形）。本番DB上で取引内・最後に ROLLBACK ＝ 何も残らない。
-- 使い方: 下の3か所（表名・列名・列の種類）を置き換えて流す。波0（関数 my_store_ids / my_user_ids）が適用済みであること。
--   __T__   = 表名（例 kd_store_monthly_summary）
--   __COL__ = 鍵の列名（例 corporation_id / store_id / user_id）
--   __EXPR__= 制限の式（例 corporation_id in (select public.my_corp_ids()) ／ store_id in (select public.my_store_ids()) ／ user_id in (select public.my_user_ids())）
-- 結果: 在職の人ごとに「今見える行数（before）」と「制限つきの鍵を足した後の行数（after）」。差が0の人だけなら、そのまま適用してよい。
begin;
create temp table shadow(uid uuid, role text, before_n bigint, after_n bigint, ms_before numeric, ms_after numeric);
do $$
declare r record; n bigint; t0 timestamptz; t1 timestamptz;
begin
  for r in select u.id, u.role from public.users u where coalesce(u.is_active,true) loop
    perform set_config('request.jwt.claim.sub', r.id::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', r.id, 'role', 'authenticated')::text, true);
    set local role authenticated;
    t0 := clock_timestamp(); execute 'select count(*) from public.__T__' into n; t1 := clock_timestamp();
    reset role;
    insert into shadow values (r.id, r.role, n, null, extract(milliseconds from t1 - t0), null);
  end loop;
end $$;
-- 制限つきの鍵（このテストの中だけ・最後に取り消す）
create policy tenant_gate_shadow on public.__T__ as restrictive for all to authenticated
  using (__EXPR__) with check (__EXPR__);
do $$
declare r record; n bigint; t0 timestamptz; t1 timestamptz;
begin
  for r in select uid from shadow loop
    perform set_config('request.jwt.claim.sub', r.uid::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', r.uid, 'role', 'authenticated')::text, true);
    set local role authenticated;
    t0 := clock_timestamp(); execute 'select count(*) from public.__T__' into n; t1 := clock_timestamp();
    reset role;
    update shadow set after_n = n, ms_after = extract(milliseconds from t1 - t0) where uid = r.uid;
  end loop;
end $$;
select role, count(*) people, count(*) filter (where before_n <> after_n) people_with_diff,
       sum(before_n) rows_before, sum(after_n) rows_after, round(avg(ms_before),1) avg_ms_before, round(avg(ms_after),1) avg_ms_after
from shadow group by role order by role;
rollback;
