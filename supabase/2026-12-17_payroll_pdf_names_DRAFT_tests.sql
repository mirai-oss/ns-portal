-- 【下書き】payroll_pdf_names の試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）。赤い文章の S1〜S9・R1 がすべて OK なら合格
--   試験用のPDFの記録（保管場所の表への行。中身なし）を入れ、最後に全部取り消します。実際のファイルには触れません。
begin;
create or replace function public.payroll_pdf_names(p_month text, p_user_ids uuid[])
returns table(user_id uuid, name text, checked boolean)
language plpgsql stable security definer set search_path = public, storage as $function$
declare v_uid uuid := auth.uid(); v_master boolean := false; v_ids uuid[]; v_denied uuid[];
begin
  -- 呼べる人: 給与を見られる人（有効なマスター、または labor_cost_view を持つ人）。サーバー(service_role)も可。匿名は不可
  if v_uid is null then
    if coalesce(current_setting('request.jwt.claims', true), '') = ''
       or coalesce(current_setting('request.jwt.claims', true)::jsonb ->> 'role', '') <> 'service_role' then
      raise exception '権限がありません（ログインが必要です）';
    end if;
    v_master := true;
  else
    select u.is_master into v_master from users u where u.id = v_uid and u.is_active;
    if not found then raise exception '権限がありません'; end if;
    v_master := coalesce(v_master, false);
    if not v_master and not has_feature(v_uid, 'labor_cost_view') then raise exception '権限がありません（給与を見られる人のみ）'; end if;
  end if;
  if p_month is null or p_month !~ '^[0-9]{4}-[0-9]{2}$' then raise exception '月は 2026-11 の形で指定してください'; end if;
  if p_user_ids is null or cardinality(p_user_ids) = 0 then return; end if;
  if cardinality(p_user_ids) > 500 then raise exception '一度に指定できる人数は500人までです'; end if;
  -- 見てよい人だけ: マスター・サーバーは指定した全員。それ以外は、自分と同じ法人に今所属している人だけ
  if v_master then
    v_ids := p_user_ids;
  else
    select coalesce(array_agg(distinct x), '{}') into v_ids
      from unnest(p_user_ids) x
     where x = v_uid
        or exists (select 1 from user_corporations uc where uc.user_id = x and uc.valid_from <= current_date and (uc.valid_to is null or uc.valid_to >= current_date)
                   and uc.corporation_id in (select public.my_corp_ids()));
  end if;
  select coalesce(array_agg(distinct d), '{}') into v_denied from unnest(p_user_ids) d where not (d = any(v_ids));   -- 見てはいけない人（確認できません）
  return query
    (select i.u, substr(o.name, 38), true
       from unnest(v_ids) as i(u)
       join storage.objects o on o.bucket_id = 'payroll-pdfs' and o.name like i.u::text || '/' || p_month || '%'
      where o.name ~ ('^[0-9a-f-]{36}/' || p_month || '(_[0-9]+)?\.pdf$')
      order by i.u, o.name)
    union all
    (select d.u, null::text, false from unnest(v_denied) as d(u) order by d.u);
end $function$;
revoke all on function public.payroll_pdf_names(text, uuid[]) from public, anon;
grant execute on function public.payroll_pdf_names(text, uuid[]) to authenticated, service_role;
comment on function public.payroll_pdf_names(text, uuid[]) is '給与明細PDFの名前の一覧を1回で返す（読み取り専用・名前だけ。1人ずつの一覧取得の代わり）。権限が無いときは必ず例外（空で返さない）';

do $t$
declare v_res text := ''; v_ok boolean; v_master uuid; v_hq uuid; v_none uuid; v_a uuid; v_b uuid; v_n int; t0 timestamptz; v_ms numeric;
  v_names text[];
begin
  select id into v_master from users where is_active and is_master order by id limit 1;
  select u.id into v_hq from users u where u.is_active and not coalesce(u.is_master, false) and has_feature(u.id, 'labor_cost_view') order by u.id limit 1;
  select u.id into v_none from users u where u.is_active and not coalesce(u.is_master, false) and not has_feature(u.id, 'labor_cost_view') order by u.id limit 1;
  -- A・B は「給与明細PDFの記録が1件もない人」から選ぶ（本物の記録と名前が重ならないようにするため。試験用の行は最後に必ず取り消される）
  select u.id into v_a from users u where u.is_active and u.id not in (coalesce(v_master, v_hq), coalesce(v_hq, v_master))
     and not exists (select 1 from storage.objects o where o.bucket_id = 'payroll-pdfs' and o.name like u.id::text || '/%') order by u.id limit 1;
  select u.id into v_b from users u where u.is_active and u.id not in (v_a, coalesce(v_master, v_a), coalesce(v_hq, v_a))
     and not exists (select 1 from storage.objects o where o.bucket_id = 'payroll-pdfs' and o.name like u.id::text || '/%') order by u.id desc limit 1;
  if v_a is null or v_b is null then raise exception '試験の準備に失敗: PDFの記録がない有効な人が2人見つかりません'; end if;
  -- 試験用の記録（A: 2026-11 と 2026-11_101 と 2026-10 と 形の違うもの／B: 2026-11）
  insert into storage.objects (bucket_id, name) values
    ('payroll-pdfs', v_a::text || '/2026-11.pdf'), ('payroll-pdfs', v_a::text || '/2026-11_101.pdf'),
    ('payroll-pdfs', v_a::text || '/2026-10.pdf'), ('payroll-pdfs', v_a::text || '/2026-11_x.pdf'),
    ('payroll-pdfs', v_b::text || '/2026-11.pdf');
  -- S1 マスターで、A の 2026-11 だけが（本体＋連番）名前だけで返る
  --    並べ替えは文字コード順（collate "C"）に固定する（データベースの標準の並びだと「_101」が「.」より前に来るため）
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  select array_agg(r.name order by r.name collate "C") into v_names from public.payroll_pdf_names('2026-11', array[v_a]) r where r.checked;
  v_res := v_res || 'S1=' || case when v_names = array['2026-11.pdf', '2026-11_101.pdf'] and (select count(*) from public.payroll_pdf_names('2026-11', array[v_a]) r where not r.checked) = 0 then 'OK' else 'NG' end || ' ';
  -- S2 指定していない人（B）は返らない／指定すれば返る
  select count(*) into v_n from public.payroll_pdf_names('2026-11', array[v_a]) where user_id = v_b;
  v_ok := v_n = 0 and (select count(*) from public.payroll_pdf_names('2026-11', array[v_a, v_b]) where user_id = v_b) = 1;
  v_res := v_res || 'S2=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S3 別の月・空の配列は 0 行（エラーにならない）
  select count(*) into v_n from public.payroll_pdf_names('2026-12', array[v_a, v_b]);
  v_ok := v_n = 0 and (select count(*) from public.payroll_pdf_names('2026-11', '{}'::uuid[])) = 0;
  v_res := v_res || 'S3=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S4 給与を見られない人は例外（空で返さない）
  if v_none is not null then
    perform set_config('request.jwt.claim.sub', v_none::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', v_none::text, 'role', 'authenticated')::text, true);
    v_ok := false; begin perform * from public.payroll_pdf_names('2026-11', array[v_a]); exception when others then v_ok := sqlerrm like '%権限がありません%'; end;
    v_res := v_res || 'S4=' || case when v_ok then 'OK' else 'NG' end || ' ';
  else v_res := v_res || 'S4=対象なし '; end if;
  -- S5 給与を見られる人（マスター以外）は返る。ただし法人の所属を外すと、他の人の分は返らない（見てよい人だけ）
  if v_hq is not null then
    perform set_config('request.jwt.claim.sub', v_hq::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', v_hq::text, 'role', 'authenticated')::text, true);
    select count(*) into v_n from public.payroll_pdf_names('2026-11', array[v_a, v_b]) r where r.checked and r.name is not null;   -- 見てよい人: checked=true・name あり
    delete from user_corporations where user_id = v_hq;            -- この試験の中だけ（最後に取り消す）
    v_ok := (select count(*) from public.payroll_pdf_names('2026-11', array[v_a, v_b]) r where r.checked) = 0               -- 見てはいけない人のファイルは返らない
        and (select count(*) from public.payroll_pdf_names('2026-11', array[v_a, v_b]) r where not r.checked and r.name is null) = 2;   -- 1人1行の「確認できません」
    v_res := v_res || 'S5=' || case when v_ok then 'OK' else 'NG' end || '（所属あり=' || v_n || '行→所属なし=確認できません2人） ';
  else v_res := v_res || 'S5=対象なし '; end if;
  -- S6 匿名は呼べない／ログイン中・サーバーは呼べる
  v_ok := not has_function_privilege('anon', 'public.payroll_pdf_names(text, uuid[])', 'execute')
      and has_function_privilege('authenticated', 'public.payroll_pdf_names(text, uuid[])', 'execute')
      and has_function_privilege('service_role', 'public.payroll_pdf_names(text, uuid[])', 'execute');
  v_res := v_res || 'S6=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S7 ログインなし（claims 空）は例外
  perform set_config('request.jwt.claim.sub', '', true); perform set_config('request.jwt.claims', '', true);
  v_ok := false; begin perform * from public.payroll_pdf_names('2026-11', array[v_a]); exception when others then v_ok := sqlerrm like '%権限がありません%'; end;
  v_res := v_res || 'S7=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S8 月の形が違う・501人以上は例外
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  v_ok := false; begin perform * from public.payroll_pdf_names('2026/11', array[v_a]); exception when others then v_ok := sqlerrm like '%2026-11 の形%'; end;
  if v_ok then v_ok := false; begin perform * from public.payroll_pdf_names('2026-11', (select array_agg(gen_random_uuid()) from generate_series(1, 501))); exception when others then v_ok := sqlerrm like '%500人まで%'; end; end if;
  v_res := v_res || 'S8=' || case when v_ok then 'OK' else 'NG' end || ' ';
  -- S9 100人ぶんを1回で（時間を見る・参考）
  t0 := clock_timestamp();
  perform * from public.payroll_pdf_names('2026-11', (select array_agg(id) from (select id from users where is_active limit 100) q));
  v_ms := round(extract(epoch from (clock_timestamp() - t0)) * 1000);
  v_res := v_res || 'S9=' || case when v_ms < 3000 then 'OK' else 'NG' end || '（100人で ' || v_ms || 'ms） ';
  perform set_config('request.jwt.claim.sub', '', true); perform set_config('request.jwt.claims', '', true);
  create temp table _s(v text); insert into _s values (v_res);
end $t$;

drop function if exists public.payroll_pdf_names(text, uuid[]);
do $t$ declare v_s text; v_res text;
begin
  select v into v_s from _s;
  v_res := 'R1=' || case when to_regprocedure('public.payroll_pdf_names(text, uuid[])') is null then 'OK' else 'NG' end;
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S9 と R1 がすべて OK なら合格。「対象なし」は、その役割の人がいないため飛ばしたもの）: % ／ %', v_s, v_res;
end $t$;
