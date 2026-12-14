-- 24番 ③の前の準備: resolve_store が、日付を渡されたらその日の運営法人（期間）で法人を返すようにする
-- 【下書き・未適用】本番へ入れる前に、社長のOK＋ begin; … rollback; での予行が必要。
-- 変更は2種類だけ: ①最後に返す法人 ②④店舗名・⑤別名・⑥部分一致で候補が複数のときの「法人ヒントで絞る」3か所。どちらも「日付(p_as_of)が渡されたらその日の運営法人（期間）、日付なしは今までと完全に同じ」。シグネチャ・権限は変えない。
-- 呼び出し側（日次・kd 系=担当A、請求書・インフォマート=担当C）が、取込の日付を p_as_of に渡す形に順次直す。
-- 司令塔の指摘(12/15): 「新横浜」の部分一致で 黒霧屋(今LiveGate)・じんべぇ(N-Style)・鶏武者(トーホー) が候補になるため、③後に10月以前の請求書がずれないよう②も期間で判定する。
begin;
CREATE OR REPLACE FUNCTION public.resolve_store(p_source text, p_external_id text DEFAULT NULL::text, p_code text DEFAULT NULL::text, p_name text DEFAULT NULL::text, p_corp_hint text DEFAULT NULL::text, p_log boolean DEFAULT true, p_as_of date DEFAULT NULL::date)
 RETURNS TABLE(store_id uuid, brand_id uuid, corporation_id uuid, confidence text, matched_by text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_today date := coalesce(p_as_of, (now() at time zone 'Asia/Tokyo')::date);
  v_hint_corp uuid := smv2_corp_id_from_hint(p_corp_hint);
  v_n text := smv2_norm(p_name);
  v_store uuid; v_brand uuid; v_map public.store_external_mappings%rowtype;
  v_conf text; v_by text; v_cnt int;
  v_ids uuid[];
begin
  -- ①〜③ 外部マッピング（有効・期間内）。スマレジ系（契約ごとに店舗IDを採番）は契約＝法人ヒントで絞り、
  --   絞れず複数店舗に当たる場合は誤って当てずに次の段へ（smv2_pick_mapping）
  if p_external_id is not null and btrim(p_external_id) <> '' then
    select m.* into v_map from public.smv2_pick_mapping(p_source, 'id', btrim(p_external_id), v_hint_corp, v_today) m;
    if found then v_store := v_map.store_id; v_brand := v_map.brand_id; v_conf := 'exact'; v_by := 'mapping:external_id'; end if;
  end if;
  if v_store is null and p_code is not null and btrim(p_code) <> '' then
    select m.* into v_map from public.smv2_pick_mapping(p_source, 'code', btrim(p_code), v_hint_corp, v_today) m;
    if found then v_store := v_map.store_id; v_brand := v_map.brand_id; v_conf := 'exact'; v_by := 'mapping:code'; end if;
  end if;
  if v_store is null and p_name is not null and btrim(p_name) <> '' then
    select m.* into v_map from public.smv2_pick_mapping(p_source, 'name', btrim(p_name), v_hint_corp, v_today) m;
    if found then v_store := v_map.store_id; v_brand := v_map.brand_id; v_conf := 'exact'; v_by := 'mapping:name'; end if;
  end if;

  -- ④ stores.name（正規化一致。同名が複数なら法人ヒントで絞る。絞れなければ未確定）
  if v_store is null and v_n <> '' then
    select array_agg(s.id) into v_ids from public.stores s where smv2_norm(s.name) = v_n or smv2_norm(s.display_name) = v_n;
    v_cnt := coalesce(array_length(v_ids,1),0);
    if v_cnt > 1 and v_hint_corp is not null then
      select array_agg(s.id) into v_ids from public.stores s
        where s.id = any(v_ids) and (case when p_as_of is null then s.corporation_id else public.store_corporation_on(s.id, p_as_of) end) = v_hint_corp;
      v_cnt := coalesce(array_length(v_ids,1),0);
    end if;
    if v_cnt = 1 then v_store := v_ids[1]; v_conf := 'high'; v_by := 'store_name'; end if;
  end if;

  -- ⑤ store_aliases（正規化一致）
  if v_store is null and v_n <> '' then
    select array_agg(distinct a.store_id) into v_ids from public.store_aliases a where smv2_norm(a.alias) = v_n;
    v_cnt := coalesce(array_length(v_ids,1),0);
    if v_cnt > 1 and v_hint_corp is not null then
      select array_agg(s.id) into v_ids from public.stores s where s.id = any(v_ids) and (case when p_as_of is null then s.corporation_id else public.store_corporation_on(s.id, p_as_of) end) = v_hint_corp;
      v_cnt := coalesce(array_length(v_ids,1),0);
    end if;
    if v_cnt = 1 then v_store := v_ids[1]; v_conf := 'high'; v_by := 'store_alias'; end if;
  end if;

  -- ⑥ 正規化後の部分一致（2文字以上・候補がちょうど1店舗のときだけ。confidence='low'）
  if v_store is null and length(v_n) >= 2 then
    select array_agg(distinct c.sid) into v_ids from (
      select s.id as sid, smv2_norm(s.name) as nm from public.stores s
      union all select s.id, smv2_norm(s.display_name) from public.stores s where s.display_name is not null
      union all select a.store_id, smv2_norm(a.alias) from public.store_aliases a
    ) c where c.nm <> '' and (position(v_n in c.nm) > 0 or position(c.nm in v_n) > 0)
      and length(c.nm) >= 2;
    v_cnt := coalesce(array_length(v_ids,1),0);
    if v_cnt > 1 and v_hint_corp is not null then
      select array_agg(s.id) into v_ids from public.stores s where s.id = any(v_ids) and (case when p_as_of is null then s.corporation_id else public.store_corporation_on(s.id, p_as_of) end) = v_hint_corp;
      v_cnt := coalesce(array_length(v_ids,1),0);
    end if;
    if v_cnt = 1 then v_store := v_ids[1]; v_conf := 'low'; v_by := 'partial'; end if;
  end if;

  -- ⑦ 未解決: 0行を返し kd_unresolved_names へ1行記録（既存の隔離の仕組み・Lark通知は既存の kd-unresolved-check に乗る）
  if v_store is null then
    if p_log and coalesce(nullif(btrim(p_name),''), nullif(btrim(p_code),''), nullif(btrim(p_external_id),'')) is not null then
      perform public.kd_report_unresolved_name(
        'resolve_store:' || coalesce(p_source,'?'), 'store',
        coalesce(nullif(btrim(p_name),''), nullif(btrim(p_code),''), btrim(p_external_id)),
        jsonb_build_object('external_id', p_external_id, 'code', p_code, 'corp_hint', p_corp_hint));
    end if;
    return;
  end if;

  -- 24番(12/15): 日付(p_as_of)を渡された呼び出しは「その日の運営法人」（期間）で返す。日付なしは今までどおり stores の今の法人
  select case when p_as_of is null then s.corporation_id else public.store_corporation_on(s.id, p_as_of) end into corporation_id from public.stores s where s.id = v_store;
  if corporation_id is null and v_map.corporation_hint is not null then
    corporation_id := smv2_corp_id_from_hint(v_map.corporation_hint);
  end if;
  if v_brand is null then
    select r.brand_id into v_brand from public.store_brand_relations r
      where r.store_id = v_store and r.is_primary and (r.effective_to is null or r.effective_to >= v_today) limit 1;
  end if;
  store_id := v_store; brand_id := v_brand; confidence := v_conf; matched_by := v_by;
  return next;
end $function$;
commit;
