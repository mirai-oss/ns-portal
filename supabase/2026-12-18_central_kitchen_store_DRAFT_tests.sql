-- 【下書き】セントラルキッチン店舗化の試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）。S1〜S7 と R1 がすべて OK なら合格。
--   店舗の1行の旗と関数を、この中で切り替え→確認→戻しの順に動かし、最後の例外で全部取り消す。本部タスク等の生成は動かさない。
begin;
create temp table _st(k text primary key, v text);
-- 前半: 切り替え前の状態を控え、切り替え（本番に入れる文と同じ）
do $t$
declare v_ck constant uuid := '24bebfd7-3f2e-4774-8da7-a4b317dfab98'; v_res text := ''; v_master uuid; v_ids text; v_before jsonb; v_old_view jsonb;
begin
  select id into v_master from users where is_active and is_master order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  select string_agg(id::text, ',' order by id) into v_ids from stores where is_active;
  insert into _st values ('ids_before', v_ids);
  insert into _st values ('acl', (select proacl::text from pg_proc where proname='fl_thresholds_missing' and pronamespace='public'::regnamespace));
  -- S1 切り替え前: 営業中13・セントラルキッチンは営業前・central_kitchen
  v_res := v_res || 'S1=' || case when (select count(*) from stores where is_active)=13 and (select not is_active and location_type='central_kitchen' from stores where id=v_ck) then 'OK' else 'NG' end || ' ';
  v_before := public.fl_thresholds_missing('2026-12');
  insert into _st values ('before', v_before::text);
  update public.stores set is_active = true where id=v_ck and location_type='central_kitchen' and is_active=false;
  -- S2 旧い関数のままだと、セントラルキッチンが「未設定」に出る（＝直しが要る証拠）
  v_old_view := public.fl_thresholds_missing('2026-12');
  v_res := v_res || 'S2=' || case when exists (select 1 from jsonb_array_elements(v_old_view) e where (e->>'store_id')::uuid = v_ck) then 'OK' else 'NG' end || ' ';
  insert into _st values ('res', v_res);
end $t$;
-- 関数の置き換え（本番に入れる文と同じ）
CREATE OR REPLACE FUNCTION public.fl_thresholds_missing(p_ym text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public._fl_require_master();
  return coalesce((select jsonb_agg(jsonb_build_object('store_id', s.id, 'store_name', s.name,
           'missing', (select jsonb_agg(m.metric) from (values ('labor'),('food'),('fl')) m(metric)
                       where not exists (select 1 from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym and t.metric = m.metric))) order by s.sort_order, s.name)
         from public.stores s where s.is_active and s.location_type = 'store'
           and (select count(*) from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym) < 3), '[]'::jsonb);
end $function$;
-- 後半
do $t$
declare v_ck constant uuid := '24bebfd7-3f2e-4774-8da7-a4b317dfab98'; v_res text; v_master uuid; v_plain uuid; v_after jsonb; v_n int; v_err text;
begin
  select v into v_res from _st where k='res';
  select id into v_master from users where is_active and is_master order by id limit 1;
  select id into v_plain from users where is_active and not coalesce(is_master,false) order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  -- S3 置き換え後: セントラルキッチンが出ず、結果は切り替え前と同じ
  v_after := public.fl_thresholds_missing('2026-12');
  v_res := v_res || 'S3=' || case when v_after::text = (select v from _st where k='before') and not exists (select 1 from jsonb_array_elements(v_after) e where (e->>'store_id')::uuid = v_ck) then 'OK' else 'NG' end || ' ';
  -- S4 営業中は14・うち種別が店舗は、切り替え前の営業中13店と同じ
  v_res := v_res || 'S4=' || case when (select count(*) from stores where is_active)=14
      and (select string_agg(id::text, ',' order by id) from stores where is_active and location_type='store') = (select v from _st where k='ids_before') then 'OK' else 'NG' end || ' ';
  -- S5 権限が変わっていない／マスター以外は今までどおり呼べない
  v_err := null;
  perform set_config('request.jwt.claim.sub', v_plain::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_plain::text, 'role', 'authenticated')::text, true);
  begin perform public.fl_thresholds_missing('2026-12'); exception when others then v_err := sqlstate; end;
  perform set_config('request.jwt.claim.sub', '', true); perform set_config('request.jwt.claims', '', true);
  v_res := v_res || 'S5=' || case when (select proacl::text from pg_proc where proname='fl_thresholds_missing' and pronamespace='public'::regnamespace) = (select v from _st where k='acl') and v_err='42501' then 'OK' else 'NG('||coalesce(v_err,'-')||')' end || ' ';
  -- S6 本部タスク: 有効なテンプレのうち「店ごとに作る手順」が 0 本＝切り替えで新しく作られるものは無い
  select count(*) into v_n from hq_task_template_steps ts join hq_task_templates t on t.id=ts.template_id
    where t.is_active and ts.kind='check' and (ts.store_scope is not null or ts.store_ids is not null);
  v_res := v_res || 'S6=' || case when v_n=0 then 'OK' else 'NG('||v_n||'本)' end || ' ';
  -- S7 精算の旗は触っていない（セントラルキッチンは両方 false のまま）
  v_res := v_res || 'S7=' || case when (select not coalesce(seisan_target,false) and not coalesce(seisan_pl_categories_target,false) from stores where id=v_ck) then 'OK' else 'NG' end || ' ';
  update _st set v = v_res where k='res';
end $t$;

-- 戻しの試験（戻しの文と同じ）
update public.stores set is_active = false where id='24bebfd7-3f2e-4774-8da7-a4b317dfab98' and location_type='central_kitchen';
CREATE OR REPLACE FUNCTION public.fl_thresholds_missing(p_ym text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public._fl_require_master();
  return coalesce((select jsonb_agg(jsonb_build_object('store_id', s.id, 'store_name', s.name,
           'missing', (select jsonb_agg(m.metric) from (values ('labor'),('food'),('fl')) m(metric)
                       where not exists (select 1 from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym and t.metric = m.metric))) order by s.sort_order, s.name)
         from public.stores s where s.is_active
           and (select count(*) from public.fl_rating_thresholds t where t.store_id = s.id and t.year_month = p_ym) < 3), '[]'::jsonb);
end $function$;
do $t$ declare v_s text; v_res text;
begin
  select v into v_s from _st where k='res';
  v_res := 'R1=' || case when (select count(*) from stores where is_active)=13 and (select not is_active from stores where id='24bebfd7-3f2e-4774-8da7-a4b317dfab98')
                          and (select md5(pg_get_functiondef(p.oid)) from pg_proc p where p.proname='fl_thresholds_missing' and p.pronamespace='public'::regnamespace) = '08f108abeee806bd097a42d91df8453a' then 'OK' else 'NG' end;
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S7 と R1 がすべて OK なら合格）: % %', v_s, v_res;
end $t$;
