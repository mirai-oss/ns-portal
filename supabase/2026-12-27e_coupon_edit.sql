-- クーポンを画面から直す（2026-12-27）。流し直してもよい（create or replace だけ。データは変えない）
--   ① 続けて頼んだとき、待っているクーポンの直しを消さない（1つの仕事にまとめる）
--   ② 画面から直した所に「日付が来たら変わる」予定があれば、直しが媒体に入ったときに、その欄の予定だけを外す（あとから書いた文を残す）
begin;
create or replace function public.shp_coupons_merge(a jsonb, b jsonb) returns jsonb language sql immutable set search_path to 'public', 'pg_temp' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', z.id, 'set', z.s) order by z.id), '[]'::jsonb) from (
    select coalesce(x->>'id', y->>'id') id, coalesce(x->'set', '{}'::jsonb) || coalesce(y->'set', '{}'::jsonb) s
      from jsonb_array_elements(coalesce(a, '[]'::jsonb)) x full join jsonb_array_elements(coalesce(b, '[]'::jsonb)) y on x->>'id' = y->>'id') z
$$;
-- list から、drop に書いてあるクーポンの欄を抜く
create or replace function public.shp_coupons_drop(list jsonb, gone jsonb) returns jsonb language sql immutable set search_path to 'public', 'pg_temp' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', z.id, 'set', z.s) order by z.id), '[]'::jsonb) from (
    select x->>'id' id, (x->'set') - coalesce((select array_agg(k) from jsonb_array_elements(coalesce(gone, '[]'::jsonb)) g, jsonb_object_keys(g->'set') k where g->>'id' = x->>'id'), '{}'::text[]) s
      from jsonb_array_elements(coalesce(list, '[]'::jsonb)) x) z where z.s <> '{}'::jsonb
$$;

-- p_items: [{account_id, changes, expected, keep}]。keep=true なら、待っている仕事のほかの項目も一緒に入れる（クーポンだけ直すとき）
create or replace function public.shp_push(p_items jsonb, p_user uuid) returns integer language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare x jsonb; n integer := 0; v_run jsonb; c jsonb; e jsonb; q public.crs_push_jobs;
begin
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  for x in select * from jsonb_array_elements(p_items) loop
    c := x->'changes'; e := x->'expected';
    select * into q from crs_push_jobs where account_id = (x->>'account_id')::uuid and kind = 'shop_update' and status = 'queued' order by created_at desc limit 1 for update;
    if found then
      if q.changes ? 'coupons' then
        e := e || jsonb_build_object('coupons', case when c ? 'coupons' and jsonb_typeof(e->'coupons') = 'array'
          then (select jsonb_agg(shp_coupons_merge(b.v, a.v)) from jsonb_array_elements(q.expected->'coupons') a(v), jsonb_array_elements(e->'coupons') b(v))
          else q.expected->'coupons' end);
        c := c || jsonb_build_object('coupons', shp_coupons_merge(q.changes->'coupons', c->'coupons'));
      end if;
      if coalesce((x->>'keep')::boolean, false) then c := q.changes || c; e := q.expected || e; end if;
    end if;
    update crs_push_jobs set status = 'cancelled', finished_at = now(), error = '新しい内容に置きかえました'
     where account_id = (x->>'account_id')::uuid and kind = 'shop_update' and status = 'queued';
    -- 今ちょうど入れている内容も、「直してよい内容」に足す（続けて保存したとき、自分の直しを、ほかの人の直しと間違えない）
    v_run := null;
    select changes into v_run from crs_push_jobs where account_id = (x->>'account_id')::uuid and kind = 'shop_update' and status = 'running' limit 1;
    insert into crs_push_jobs (account_id, kind, changes, expected, created_by)
    values ((x->>'account_id')::uuid, 'shop_update', c,
      (select jsonb_object_agg(k.key, case when not coalesce(v_run ? k.key, false) then k.value
          when k.key = 'coupons' then k.value || (select jsonb_agg(shp_coupons_merge(b.v, v_run->'coupons')) from jsonb_array_elements(k.value) b(v))
          else k.value || jsonb_build_array(v_run->k.key) end) from jsonb_each(e) k), p_user);
    n := n + 1;
  end loop;
  return n;
end $function$;

create or replace function public.shp_plan_drop() returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare r public.shp_scheduled; c jsonb; e jsonb; g jsonb;
begin
  if coalesce(new.result->>'verified', '') <> 'true' or exists (select 1 from shp_scheduled where job_id = new.id) then return new; end if; -- 予定どおりの仕事が終わっても、次の予定は外さない
  for r in select * from shp_scheduled where account_id = new.account_id and queued_at is null and changes ?| array(select jsonb_object_keys(new.changes)) for update loop
    c := r.changes - array(select k from jsonb_object_keys(new.changes) k where k <> 'coupons');
    e := r.expected - array(select k from jsonb_object_keys(new.changes) k where k <> 'coupons');
    if c ? 'coupons' and new.changes ? 'coupons' then
      g := shp_coupons_drop(c->'coupons', new.changes->'coupons');
      if g = '[]'::jsonb then c := c - 'coupons'; e := e - 'coupons';
      else c := c || jsonb_build_object('coupons', g); e := e || jsonb_build_object('coupons', (select jsonb_agg(shp_coupons_drop(v, new.changes->'coupons')) from jsonb_array_elements(e->'coupons') v)); end if;
    end if;
    if c = '{}'::jsonb then delete from shp_scheduled where id = r.id; else update shp_scheduled set changes = c, expected = e where id = r.id; end if;
  end loop;
  return new;
end $function$;
drop trigger if exists shp_plan_drop on public.crs_push_jobs;
create trigger shp_plan_drop after update of status on public.crs_push_jobs for each row when (new.kind = 'shop_update' and new.status = 'done' and old.status is distinct from 'done') execute function public.shp_plan_drop();
revoke all on function public.shp_coupons_merge(jsonb, jsonb), public.shp_coupons_drop(jsonb, jsonb), public.shp_plan_drop(), public.shp_push(jsonb, uuid) from public, anon, authenticated;
grant execute on function public.shp_coupons_merge(jsonb, jsonb), public.shp_coupons_drop(jsonb, jsonb), public.shp_push(jsonb, uuid) to service_role;
commit;
