-- 【下書き】法人ごとの本社の店3つを足す試験（取り消す前提。本番に1回流し、最後に必ず例外で止めて全部取り消す）。S1〜S9 と R1 がすべて OK なら合格（I1 は参考）。
--   追加（DRAFT.sql と同じ文）→ 前後の比較 → 戻し（ROLLBACK.sql と同じ文）の順に動かし、最後の例外で全部取り消す。本部タスク等の生成は動かさない。
begin;
create temp table _st(k text primary key, v text);

-- 前半: 追加前の状態を控える（マスターとして）
do $t$
declare v_master uuid; v_real text; v_views text := ''; r record; v_c bigint; v_hint text;
begin
  select id into v_master from users where is_active and is_master order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  insert into _st values ('tot', (select count(*)::text from stores));
  insert into _st values ('types', (select string_agg(location_type || ':' || n, ',' order by location_type) from (select location_type, count(*) n from stores group by 1) q));
  insert into _st values ('act_ids', (select string_agg(id::text, ',' order by id) from stores where is_active));
  insert into _st values ('fl', public.fl_thresholds_missing('2026-12')::text);
  insert into _st values ('mine', (select coalesce(string_agg(x::text, ',' order by x), '') from public.my_store_ids() x));
  for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'v' and c.relname in ('ai_users_v', 'onboarding_workflow_v', 'report_channel_matrix_v', 'v_staff_store_audit_rows', 'v_user_corporations_expected', 'google_review_log_v', 'recruit_funnel_v') order by 1 loop
    execute format('select count(*) from public.%I', r.relname) into v_c;
    v_views := v_views || r.relname || '=' || v_c || ';';
  end loop;
  insert into _st values ('views', v_views);
  insert into _st values ('asr', md5(public.all_stores_report_vm(((now() at time zone 'Asia/Tokyo')::date - 1))::text));
  insert into _st values ('steps', (select count(*)::text from hq_task_steps));
  insert into _st values ('chat', (select count(*)::text from chat_rooms));
  insert into _st values ('per', (select count(*)::text from store_corporation_periods));
  insert into _st values ('sk_n', (select count(*)::text from stores s join corporations c on c.id = s.corporation_id where c.name = 'SK'));
  select name into v_real from stores where is_active and location_type = 'store' order by sort_order limit 1;
  insert into _st values ('real_name', v_real);
  insert into _st values ('rs_real', coalesce((select store_id::text from public.resolve_store('invoice', null, null, v_real, null, false, null) limit 1), '-'));
  insert into _st values ('rs_honbu', coalesce((select store_id::text from public.resolve_store('invoice', null, null, '本部', null, false, null) limit 1), '-'));
  insert into _st values ('rs_nshq', coalesce((select store_id::text from public.resolve_store('invoice', null, null, 'N-Style 本社', null, false, null) limit 1), '-'));
  -- S1 追加前: 店舗マスタは16行（店13・本社の店2・セントラルキッチン1）で、新しい名前・店番号は空いている
  insert into _st values ('res', 'S1=' || case when (select count(*) from stores) = 16
       and not exists (select 1 from stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') or store_no in ('102', '103', '104')) then 'OK' else 'NG' end || ' ');
end $t$;

-- ここから本番に入れる文（DRAFT.sql と同じ）
-- 前提の確認（ずれていたら何もせず止める）
do $g$
declare v_n int;
begin
  select count(*) into v_n from public.corporations where name in ('トーホー', 'LiveGate', 'SK');
  if v_n <> 3 then raise exception '前提が違います: 法人（トーホー・LiveGate・SK）が3つそろっていません（%）', v_n; end if;
  if exists (select 1 from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社')) then raise exception '前提が違います: 同じ名前の店がすでにあります'; end if;
  if exists (select 1 from public.stores where store_no in ('102', '103', '104')) then raise exception '前提が違います: 店番号 102〜104 がすでに使われています'; end if;
  if exists (select 1 from public.stores s join public.corporations c on c.id = s.corporation_id
              where s.location_type = 'hq' and c.name in ('トーホー', 'LiveGate', 'SK')) then raise exception '前提が違います: トーホー・LiveGate・SK にすでに本社の店があります'; end if;
  select count(*) into v_n from public.stores;
  if v_n <> 16 then raise exception '前提が違います: 店舗マスタの行数が16ではありません（%）', v_n; end if;
end $g$;

-- 店を3つ足す（営業中にはしない・精算/Lark の旗は全部 false・住所などは空）
insert into public.stores (name, display_name, location_type, is_active, corporation_id, sort_order, store_no, seisan_target, seisan_pl_categories_target, lark_enabled)
select v.nm, v.nm, 'hq', false, c.id, v.so, v.sn, false, false, false
  from (values ('トーホー 本社', 'トーホー', 16, '102'), ('LiveGate 本社', 'LiveGate', 17, '103'), ('SK 本社', 'SK', 18, '104')) v(nm, cn, so, sn)
  join public.corporations c on c.name = v.cn;

-- 法人の期間（N-Style 本社と同じ形: 2000-01-01 から現在まで）
insert into public.store_corporation_periods (store_id, corporation_id, valid_from, valid_to, note)
select s.id, s.corporation_id, date '2000-01-01', null, '本社の店を法人ごとに追加（2026-12-18・N-Style 本社と同じ形）'
  from public.stores s where s.name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');

-- 入れたあとの確認（ずれていたら全部取り消して止める）。チャットの部屋は店を足すときの仕組み(trg_new_store)が自動で1つずつ作る
do $g$
declare v_n int;
begin
  select count(*) into v_n from public.stores;
  if v_n <> 19 then raise exception '結果が違います: 店舗マスタの行数が19ではありません（%）', v_n; end if;
  select count(*) into v_n from public.stores s join public.corporations c on c.id = s.corporation_id
    where s.name = c.name || ' 本社' and s.location_type = 'hq' and not s.is_active and not s.seisan_target and not s.seisan_pl_categories_target and not s.lark_enabled;
  if v_n <> 3 then raise exception '結果が違います: 新しい本社の店3つの形が想定と違います（%）', v_n; end if;
  select count(*) into v_n from public.chat_rooms r join public.stores s on s.id = r.store_id where s.name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');
  if v_n <> 3 then raise exception '結果が違います: チャットの部屋が3つになっていません（%）', v_n; end if;
  select count(*) into v_n from public.store_corporation_periods p join public.stores s on s.id = p.store_id where s.name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');
  if v_n <> 3 then raise exception '結果が違います: 法人の期間が3つになっていません（%）', v_n; end if;
  if (select count(*) from public.stores where is_active) <> 14 then raise exception '結果が違います: 営業中の店の数が変わっています'; end if;
end $g$;

-- 後半: 追加後の確認
do $t$
declare v_res text; v_master uuid; v_views text := ''; r record; v_c bigint; v_new text[]; v_bad text := ''; v_ids text[]; v_toho uuid; v_lg uuid; v_sk uuid; v_real text;
begin
  select v into v_res from _st where k = 'res';
  select id into v_master from users where is_active and is_master order by id limit 1;
  perform set_config('request.jwt.claim.sub', v_master::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_master::text, 'role', 'authenticated')::text, true);
  select array_agg(id::text order by name) into v_new from stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社');
  select id into v_toho from stores where name = 'トーホー 本社'; select id into v_lg from stores where name = 'LiveGate 本社'; select id into v_sk from stores where name = 'SK 本社';
  -- S2 新しい3行: 種別 hq・営業中ではない・法人が各社・旗は全部 false・店番号と並び順が想定どおり・名前と表示名が同じ
  v_res := v_res || 'S2=' || case when (select count(*) from stores) = 19 and (select count(*) from stores s join corporations c on c.id = s.corporation_id
        where s.location_type = 'hq' and not s.is_active and s.name = c.name || ' 本社' and s.display_name = s.name
          and not s.seisan_target and not s.seisan_pl_categories_target and not s.lark_enabled
          and (c.name, s.store_no, s.sort_order) in (('トーホー', '102', 16), ('LiveGate', '103', 17), ('SK', '104', 18))) = 3 then 'OK' else 'NG' end || ' ';
  -- S3 営業中の店の一覧は、追加の前後で同じ（日報・本部タスク・精算・売上の店一覧に新しい本社は出ない）
  v_res := v_res || 'S3=' || case when (select string_agg(id::text, ',' order by id) from stores where is_active) = (select v from _st where k = 'act_ids')
        and (select string_agg(location_type || ':' || n, ',' order by location_type) from (select location_type, count(*) n from stores group by 1) q) = replace((select v from _st where k = 'types'), 'hq:2', 'hq:5') then 'OK' else 'NG' end || ' ';
  -- S4 評価しきい値の「未設定」の一覧は、追加の前後で同じ（注意パネル）
  v_res := v_res || 'S4=' || case when public.fl_thresholds_missing('2026-12')::text = (select v from _st where k = 'fl') then 'OK' else 'NG' end || ' ';
  -- S5 本部タスク: 有効なテンプレのうち「店ごとに作る手順」が 0 本・本部タスクの手順の件数は同じ
  select count(*) into v_c from hq_task_template_steps ts join hq_task_templates t on t.id = ts.template_id
    where t.is_active and ts.kind = 'check' and (ts.store_scope is not null or ts.store_ids is not null);
  v_res := v_res || 'S5=' || case when v_c = 0 and (select count(*)::text from hq_task_steps) = (select v from _st where k = 'steps') then 'OK' else 'NG' end || ' ';
  -- S6 店舗マスタを読む画面・集計の入口: 店に紐づく記録から作る見え方の行数と、全店舗日報のまとめは同じ
  for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'v' and c.relname in ('ai_users_v', 'onboarding_workflow_v', 'report_channel_matrix_v', 'v_staff_store_audit_rows', 'v_user_corporations_expected', 'google_review_log_v', 'recruit_funnel_v') order by 1 loop
    execute format('select count(*) from public.%I', r.relname) into v_c;
    v_views := v_views || r.relname || '=' || v_c || ';';
  end loop;
  v_res := v_res || 'S6=' || case when v_views = (select v from _st where k = 'views')
        and md5(public.all_stores_report_vm(((now() at time zone 'Asia/Tokyo')::date - 1))::text) = (select v from _st where k = 'asr') then 'OK' else 'NG' end || ' ';
  -- S7 店名の解決（resolve_store）: 既存の「本部」「N-Style 本社」「実店舗」の結果は同じ。新しい名前は法人のヒントがあれば新しい本社に決まる
  select v into v_real from _st where k = 'real_name';
  v_res := v_res || 'S7=' || case when coalesce((select store_id::text from public.resolve_store('invoice', null, null, v_real, null, false, null) limit 1), '-') = (select v from _st where k = 'rs_real')
        and coalesce((select store_id::text from public.resolve_store('invoice', null, null, '本部', null, false, null) limit 1), '-') = (select v from _st where k = 'rs_honbu')
        and coalesce((select store_id::text from public.resolve_store('invoice', null, null, 'N-Style 本社', null, false, null) limit 1), '-') = (select v from _st where k = 'rs_nshq')
        and (select store_id from public.resolve_store('invoice', null, null, 'トーホー 本社', 'トーホー', false, null) limit 1) = v_toho
        and (select store_id from public.resolve_store('invoice', null, null, 'LiveGate 本社', 'LiveGate', false, null) limit 1) = v_lg
        and (select store_id from public.resolve_store('invoice', null, null, 'SK 本社', 'SK', false, null) limit 1) = v_sk then 'OK' else 'NG' end || ' ';
  -- S8 「自分の法人の店」(my_store_ids・マスターの場合): 増えるのは新しい本社の3つだけ（法人を限定された人が自分の法人の本社を見られる元）
  v_res := v_res || 'S8=' || case when (select coalesce(string_agg(x::text, ',' order by x), '') from public.my_store_ids() x) =
        (select string_agg(i, ',' order by i) from (select unnest(string_to_array(nullif((select v from _st where k = 'mine'), ''), ',')) i union all select unnest(v_new)) q) then 'OK' else 'NG' end || ' ';
  -- S9 付属の記録: チャットの部屋3・法人の期間3が増え、新しい本社の店を参照する他の記録はどのテーブルにも無い
  for r in select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
            where c.table_schema = 'public' and c.column_name = 'store_id' and c.table_name not in ('chat_rooms', 'store_corporation_periods') loop
    execute format('select count(*) from public.%I where store_id::text = any($1)', r.table_name) into v_c using v_new;
    if v_c > 0 then v_bad := v_bad || r.table_name || '=' || v_c || ' '; end if;
  end loop;
  v_res := v_res || 'S9=' || case when v_bad = '' and (select count(*) from chat_rooms)::text = ((select v from _st where k = 'chat')::int + 3)::text
        and (select count(*) from store_corporation_periods)::text = ((select v from _st where k = 'per')::int + 3)::text then 'OK' else 'NG(' || v_bad || ')' end || ' ';
  -- 参考（合否に入れない）: SK の店舗マスタの行数 0→1（請求書の確認 invoice-check が「店の無い法人」を見分けている所に影響する）
  v_res := v_res || 'I1=SK店舗数 ' || (select v from _st where k = 'sk_n') || '→' || (select count(*) from stores s join corporations c on c.id = s.corporation_id where c.name = 'SK') || ' ';
  perform set_config('request.jwt.claim.sub', '', true); perform set_config('request.jwt.claims', '', true);
  update _st set v = v_res where k = 'res';
end $t$;

-- 戻しの試験（ROLLBACK.sql と同じ）
do $g$
declare v_ids text[]; r record; v_c int; v_bad text := '';
begin
  select array_agg(id::text) into v_ids from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active;
  if coalesce(array_length(v_ids, 1), 0) = 0 then raise exception '戻す対象の店が見つかりません（すでに戻っている可能性）'; end if;
  for r in select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
            where c.table_schema = 'public' and c.column_name = 'store_id' and c.table_name not in ('chat_rooms', 'store_corporation_periods') loop
    execute format('select count(*) from public.%I where store_id::text = any($1)', r.table_name) into v_c using v_ids;
    if v_c > 0 then v_bad := v_bad || r.table_name || '=' || v_c || ' '; end if;
  end loop;
  if v_bad <> '' then raise exception '新しい本社の店に記録が付いているので削除しません（店は残し、非稼働のままにしてください）: %', v_bad; end if;
end $g$;
delete from public.chat_rooms where type = 'store' and store_id in (select id from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active);
delete from public.store_corporation_periods where store_id in (select id from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active);
delete from public.stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社') and location_type = 'hq' and not is_active;
do $g$ begin
  if (select count(*) from public.stores) <> 16 then raise exception '戻しの結果が違います: 店舗マスタの行数が16に戻っていません'; end if;
end $g$;

do $t$ declare v_s text; v_res text;
begin
  select v into v_s from _st where k = 'res';
  v_res := 'R1=' || case when (select count(*)::text from stores) = (select v from _st where k = 'tot')
        and not exists (select 1 from stores where name in ('トーホー 本社', 'LiveGate 本社', 'SK 本社'))
        and (select count(*)::text from chat_rooms) = (select v from _st where k = 'chat')
        and (select count(*)::text from store_corporation_periods) = (select v from _st where k = 'per')
        and (select string_agg(id::text, ',' order by id) from stores where is_active) = (select v from _st where k = 'act_ids') then 'OK' else 'NG' end;
  raise exception '試験の結果（赤い文章が出るのが正常です。全部元に戻っています。S1〜S9 と R1 がすべて OK なら合格。I1 は参考）: % %', v_s, v_res;
end $t$;
