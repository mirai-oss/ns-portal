-- 2026-12-01d の戻し
begin;
CREATE OR REPLACE FUNCTION public.cost_transfer_add(p_date date, p_from text, p_to text, p_items jsonb, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; r jsonb; v_ids text[] := '{}'; v_total numeric := 0; v_id text; v_amt numeric; v_name text;
begin
  if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '店舗間の仕入れ移動は社長・本部のみ登録できます'); end if;
  if p_date is null then return jsonb_build_object('ok', false, 'error', '移動日が不正です'); end if;
  if coalesce(btrim(p_from), '') = '' or coalesce(btrim(p_to), '') = '' then return jsonb_build_object('ok', false, 'error', '移動元・移動先の店舗を選んでください'); end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then return jsonb_build_object('ok', false, 'error', '商品を入力してください'); end if;
  begin
    for r in select value from jsonb_array_elements(p_items) loop
      v_name := btrim(coalesce(r->>'item', '')); v_amt := nullif(btrim(coalesce(r->>'amount', '')), '')::numeric;
      if v_name = '' then raise exception '品名を入力してください'; end if;
      if v_amt is null or v_amt <= 0 then raise exception '「%」の金額を正しく入力してください', v_name; end if;
      v_id := public._ct_write(p_date, btrim(p_from), btrim(p_to), v_name, v_amt, v_actor); v_ids := v_ids || v_id; v_total := v_total + v_amt;
    end loop;
  exception when others then
    return jsonb_build_object('ok', false, 'error', sqlerrm);   -- 全か無か（途中で失敗したらここまでの書込も巻き戻る）
  end;
  return jsonb_build_object('ok', true, 'id', v_ids[1], 'ids', to_jsonb(v_ids), 'count', array_length(v_ids, 1), 'total', v_total, 'date', p_date, 'fromStore', p_from, 'toStore', p_to);
end $function$;

CREATE OR REPLACE FUNCTION public.cost_transfer_cancel(p_id text, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; n int;
begin
  if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '店舗間の仕入れ移動の取り消しは社長・本部のみ行えます'); end if;
  if coalesce(btrim(p_id), '') = '' then return jsonb_build_object('ok', false, 'error', 'idが指定されていません'); end if;
  perform set_config('app.actor', v_actor, true);
  update public.pl_entries set deleted_at = now(), updated_at = now(), updated_by = v_actor
    where deleted_at is null and memo like '店舗間移動:' || btrim(p_id) || ':%';
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('ok', false, 'error', '対象の移動が見つかりません（既に取り消し済みの可能性があります）'); end if;
  return jsonb_build_object('ok', true, 'deleted', n);
end $function$;

drop function if exists public.cost_transfer_request_link();
drop function if exists public.approval_slack_direct(text,jsonb,text);
drop function if exists public.ct_direct_info(text);
notify pgrst, 'reload schema';
commit;
