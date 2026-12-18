-- 【下書き】本部にトーホーを付ける試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）。S1〜S9 と R1 がすべて OK なら合格（I1 は参考）。
--   適用の文（DRAFT.sql と同じ。ただし「他法人宛ての請求書が本部に残っていたら止める」前提の確認だけは外す＝移し替えの前でも仕組みを確かめるため）→ 前後の比較 → 戻し（ROLLBACK.sql と同じ文）。最後の例外で全部取り消す。
begin;
create temp table _st(k text primary key, v text);

-- 前半: 変更前の状態を控える（マスターとして）
do $t$
declare v_master uuid; v_real text; v_views text := ''; r record; v_c bigint;
begin
  select id into v_master from users where is_active and is_master order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  insert into _st values ('tot', (select count(*)::text from stores));
  insert into _st values ('act_ids', (select string_agg(id::text, ',' order by id) from stores where is_active));
  insert into _st values ('fl', public.fl_thresholds_missing('2026-12')::text);
  insert into _st values ('mine', (select coalesce(string_agg(x::text, ',' order by x), '') from public.my_store_ids() x));
  for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v' and c.relname in ('ai_users_v', 'onboarding_workflow_v', 'report_channel_matrix_v', 'v_staff_store_audit_rows', 'v_user_corporations_expected', 'google_review_log_v', 'recruit_funnel_v') order by 1 loop
    execute format('select count(*) from public.%I', r.relname) into v_c;
    v_views := v_views || r.relname || '=' || v_c || ';';
  end loop;
  insert into _st values ('views', v_views);
  insert into _st values ('asr', md5(public.all_stores_report_vm(((now() at time zone 'Asia/Tokyo')::date - 1))::text));
  insert into _st values ('steps', (select count(*)::text from hq_task_steps));
  insert into _st values ('chat', (select count(*)::text from chat_rooms));
  insert into _st values ('per', (select count(*)::text from store_corporation_periods));
  select name into v_real from stores where is_active and location_type = 'store' order by sort_order limit 1;
  insert into _st values ('real_name', v_real);
  insert into _st values ('rs_real', coalesce((select store_id::text from public.resolve_store('invoice', null, null, v_real, null, false, null) limit 1), '-'));
  insert into _st values ('rs_honbu', coalesce((select store_id::text from public.resolve_store('invoice', null, null, '本部', null, false, null) limit 1), '-'));
  insert into _st values ('rs_honbu2', coalesce((select store_id::text from public.resolve_store('invoice', null, null, 'トーホー 本社', null, false, null) limit 1), '-'));
  insert into _st values ('rs_nshq', coalesce((select store_id::text from public.resolve_store('invoice', null, null, 'N-Style 本社', null, false, null) limit 1), '-'));
  insert into _st values ('honbu_row', (select md5(row(name, display_name, dash_store_name, store_no, smaregi_store_id, mf_department_name, location_type, is_active, sort_order, seisan_target, seisan_pl_categories_target)::text) from stores where id = '7750652c-6766-4246-9855-a20fe97c0c37'));
  insert into _st values ('honbu_users_corp', (select coalesce(string_agg(coalesce(s.corporation_id::text, '-'), ',' order by us.user_id), '') from user_stores us join stores s on s.id = us.store_id where us.store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and us.is_primary));
  insert into _st values ('res', 'S1=' || case when exists (select 1 from stores where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq' and not is_active and corporation_id is null) and not exists (select 1 from store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') then 'OK' else 'NG' end || ' ');
end $t$;

-- ここから本番に入れる文（DRAFT.sql と同じ）
-- 前提の確認（ずれていたら何もせず止める）
do $g$
declare v_n int; v_toho uuid;
begin
  select id into v_toho from public.corporations where name = 'トーホー';
  if v_toho is null then raise exception '前提が違います: 法人 トーホー が見つかりません'; end if;
  if not exists (select 1 from public.stores where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq' and not is_active and corporation_id is null) then
    raise exception '前提が違います: 「本部」が想定の形（hq・非稼働・法人なし）ではありません'; end if;
  if exists (select 1 from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') then raise exception '前提が違います: 本部にすでに法人の期間があります'; end if;
end $g$;

-- 本部にトーホーを付ける（1行）
update public.stores set corporation_id = (select id from public.corporations where name = 'トーホー')
 where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq' and corporation_id is null;

-- 法人の期間（2000-01-01 から現在まで）
insert into public.store_corporation_periods (store_id, corporation_id, valid_from, valid_to, note)
select s.id, s.corporation_id, date '2000-01-01', null, '本部をトーホー本社として使う（2026-12-18・社長決定）'
  from public.stores s where s.id = '7750652c-6766-4246-9855-a20fe97c0c37';

-- 入れたあとの確認（ずれていたら全部取り消して止める）
do $g$
begin
  if not exists (select 1 from public.stores s join public.corporations c on c.id = s.corporation_id
                  where s.id = '7750652c-6766-4246-9855-a20fe97c0c37' and c.name = 'トーホー' and s.name = '本部' and s.location_type = 'hq' and not s.is_active) then
    raise exception '結果が違います: 本部の形が想定と違います'; end if;
  if (select count(*) from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') <> 1 then raise exception '結果が違います: 法人の期間が1つになっていません'; end if;
  if (select count(*) from public.stores where is_active) <> 14 then raise exception '結果が違います: 営業中の店の数が変わっています'; end if;
end $g$;

-- 後半: 変更後の確認
do $t$
declare v_res text; v_master uuid; v_views text := ''; r record; v_c bigint; v_real text; v_new uuid; v_bad text := '';
begin
  select v into v_res from _st where k = 'res';
  select id into v_master from users where is_active and is_master order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  select v into v_real from _st where k = 'real_name';
  -- S2 本部: 法人がトーホーになり、名前・表示名・dash_store_name(空)・店番号・スマレジ店番号・MF部門・種別・営業中・並び順・精算の旗は変わらない。法人の期間は1行
  v_res := v_res || 'S2=' || case when (select count(*) from stores s join corporations c on c.id = s.corporation_id where s.id = '7750652c-6766-4246-9855-a20fe97c0c37' and c.name = 'トーホー') = 1
        and (select md5(row(name, display_name, dash_store_name, store_no, smaregi_store_id, mf_department_name, location_type, is_active, sort_order, seisan_target, seisan_pl_categories_target)::text) from stores where id = '7750652c-6766-4246-9855-a20fe97c0c37') = (select v from _st where k = 'honbu_row')
        and (select count(*) from store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') = 1 then 'OK' else 'NG' end || ' ';
  -- S3 営業中の店の一覧は、変更の前後で同じ（日報・本部タスク・精算・売上の店一覧に出ない）
  v_res := v_res || 'S3=' || case when (select string_agg(id::text, ',' order by id) from stores where is_active) = (select v from _st where k = 'act_ids') then 'OK' else 'NG' end || ' ';
  -- S4 評価しきい値の「未設定」の一覧は、変更の前後で同じ（注意パネル）
  v_res := v_res || 'S4=' || case when public.fl_thresholds_missing('2026-12')::text = (select v from _st where k = 'fl') then 'OK' else 'NG' end || ' ';
  -- S5 本部タスク: 有効なテンプレのうち「店ごとに作る手順」が 0 本・本部タスクの手順の件数は同じ
  select count(*) into v_c from hq_task_template_steps ts join hq_task_templates t on t.id = ts.template_id where t.is_active and ts.kind = 'check' and (ts.store_scope is not null or ts.store_ids is not null);
  v_res := v_res || 'S5=' || case when v_c = 0 and (select count(*)::text from hq_task_steps) = (select v from _st where k = 'steps') then 'OK' else 'NG' end || ' ';
  -- S6 店に紐づく記録から作る見え方の行数と、全店舗日報のまとめは同じ
  for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'v' and c.relname in ('ai_users_v', 'onboarding_workflow_v', 'report_channel_matrix_v', 'v_staff_store_audit_rows', 'v_user_corporations_expected', 'google_review_log_v', 'recruit_funnel_v') order by 1 loop
    execute format('select count(*) from public.%I', r.relname) into v_c;
    v_views := v_views || r.relname || '=' || v_c || ';';
  end loop;
  v_res := v_res || 'S6=' || case when v_views = (select v from _st where k = 'views')
        and md5(public.all_stores_report_vm(((now() at time zone 'Asia/Tokyo')::date - 1))::text) = (select v from _st where k = 'asr') then 'OK' else 'NG' end || ' ';
  -- S7 店名の解決（resolve_store）: 法人のヒントなしの結果は変更の前後で同じ（「本部」「トーホー 本社」「N-Style 本社」「実店舗」）。トーホーのヒントつきでも「トーホー 本社」は本部に決まる
  v_res := v_res || 'S7=' || case when coalesce((select store_id::text from public.resolve_store('invoice', null, null, v_real, null, false, null) limit 1), '-') = (select v from _st where k = 'rs_real')
        and coalesce((select store_id::text from public.resolve_store('invoice', null, null, 'N-Style 本社', null, false, null) limit 1), '-') = (select v from _st where k = 'rs_nshq')
        and coalesce((select store_id::text from public.resolve_store('invoice', null, null, '本部', null, false, null) limit 1), '-') = (select v from _st where k = 'rs_honbu')
        and coalesce((select store_id::text from public.resolve_store('invoice', null, null, 'トーホー 本社', null, false, null) limit 1), '-') = (select v from _st where k = 'rs_honbu2')
        and (select store_id from public.resolve_store('invoice', null, null, 'トーホー 本社', 'トーホー', false, null) limit 1) = '7750652c-6766-4246-9855-a20fe97c0c37'::uuid then 'OK' else 'NG' end || ' ';
  -- S8 「自分の法人の店」(my_store_ids・マスター): 増えるのは本部の1つだけ
  v_res := v_res || 'S8=' || case when (select coalesce(string_agg(x::text, ',' order by x), '') from public.my_store_ids() x) =
        (select string_agg(i, ',' order by i) from (select unnest(string_to_array(nullif((select v from _st where k = 'mine'), ''), ',')) i union all select '7750652c-6766-4246-9855-a20fe97c0c37') q) then 'OK' else 'NG' end || ' ';
  -- S9 本部の主な所属の人（賃金変更の承認などが見る法人）: 変更前は全員「法人なし」、変更後は全員トーホー
  v_res := v_res || 'S9=' || case when (select v from _st where k = 'honbu_users_corp') !~ '[0-9a-f]' and (select count(*) from user_stores us join stores s on s.id = us.store_id join corporations c on c.id = s.corporation_id
        where us.store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and us.is_primary and c.name = 'トーホー') = (select count(*) from user_stores where store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and is_primary) then 'OK' else 'NG' end || ' ';
  -- 参考（合否に入れない）: 本部に残っている「トーホー以外の法人宛て」の請求書の損益の件数（移し替えが済んでいれば 0）
  v_res := v_res || 'I1=他法人宛て残り' || (select count(*) from pl_entries e join invoices i on i.id::text = split_part(e.source_key, ':', 2)
        where e.store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and e.deleted_at is null and e.source_key like 'inv:%' and i.corporation_id is distinct from (select id from corporations where name = 'トーホー')) || '件 ';
  perform set_config('request.jwt.claim.sub', '', true); perform set_config('request.jwt.claims', '', true);
  update _st set v = v_res where k = 'res';
end $t$;

-- 戻しの試験（ROLLBACK.sql と同じ）
do $g$ begin
  if not exists (select 1 from public.stores s join public.corporations c on c.id = s.corporation_id where s.id = '7750652c-6766-4246-9855-a20fe97c0c37' and c.name = 'トーホー') then
    raise exception '戻す対象が見つかりません（本部にトーホーが付いていません。すでに戻っている可能性）'; end if;
  if (select count(*) from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') <> 1 then
    raise exception '戻せません: 本部の法人の期間が1つではありません（手で付けた期間がないか確認してください）'; end if;
end $g$;
delete from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37' and note = '本部をトーホー本社として使う（2026-12-18・社長決定）';
update public.stores set corporation_id = null where id = '7750652c-6766-4246-9855-a20fe97c0c37' and name = '本部' and location_type = 'hq';
do $g$ begin
  if exists (select 1 from public.stores where id = '7750652c-6766-4246-9855-a20fe97c0c37' and corporation_id is not null) then raise exception '戻しの結果が違います: 本部の法人が空に戻っていません'; end if;
  if exists (select 1 from public.store_corporation_periods where store_id = '7750652c-6766-4246-9855-a20fe97c0c37') then raise exception '戻しの結果が違います: 本部の法人の期間が残っています'; end if;
end $g$;

do $t$ declare v_s text; v_res text;
begin
  select v into v_s from _st where k = 'res';
  v_res := 'R1=' || case when (select count(*)::text from stores) = (select v from _st where k = 'tot')
        and (select count(*)::text from chat_rooms) = (select v from _st where k = 'chat')
        and (select count(*)::text from store_corporation_periods) = (select v from _st where k = 'per')
        and (select string_agg(id::text, ',' order by id) from stores where is_active) = (select v from _st where k = 'act_ids')
        and (select coalesce(string_agg(x::text, ',' order by x), '') from public.my_store_ids() x) = (select v from _st where k = 'mine')
        and (select md5(row(name, display_name, dash_store_name, store_no, smaregi_store_id, mf_department_name, location_type, is_active, sort_order, seisan_target, seisan_pl_categories_target)::text) from stores where id = '7750652c-6766-4246-9855-a20fe97c0c37') = (select v from _st where k = 'honbu_row')
        and (select corporation_id is null from stores where id = '7750652c-6766-4246-9855-a20fe97c0c37') then 'OK' else 'NG' end;
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S9 と R1 がすべて OK なら合格。I は参考）: % %', v_s, v_res;
end $t$;
