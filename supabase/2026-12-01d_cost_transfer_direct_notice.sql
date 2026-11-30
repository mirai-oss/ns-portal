-- 仕入れ移動: ①承認を通らない直接登録・取り消しを承認チャンネルに知らせる ②在職の利用者なら誰でも申請フォームを開ける  2026-12-01（担当F・社長依頼）
--   ・知らせるのは、通知がオンで 2 段階承認の設定があるとき。最終承認者本人の操作は知らせない。知らせに失敗しても登録・取り消しは成功する。
--   ・cost_transfer_add / _cancel は本番の定義を読み出して、知らせる行だけ足した。
--   戻し方: 2026-12-01d_cost_transfer_direct_notice_rollback.sql
begin;

-- 取り消す移動の内容（PL の行から組み立てる）
create or replace function public.ct_direct_info(p_id text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'date', max(split_part(e.memo, ':', 3)),
    'from', max(s.name) filter (where e.source_key like '%:out'),
    'to', max(s.name) filter (where e.source_key like '%:in'),
    'total', sum(e.amount) filter (where e.amount > 0),
    'items', coalesce(jsonb_agg(jsonb_build_object('item', regexp_replace(e.item, '（店舗間移動[←→].*）$', ''), 'amount', e.amount)) filter (where e.amount > 0), '[]'::jsonb))
  from public.pl_entries e left join public.stores s on s.id = e.store_id
  where e.deleted_at is null and e.memo like '店舗間移動:' || p_id || ':%'
$$;
-- 承認を通らない操作（直接登録・取り消し）を承認チャンネルへ。最終承認者本人の操作は知らせない
create or replace function public.approval_slack_direct(p_op text, p jsonb, p_actor text) returns void
language plpgsql security definer set search_path = public, net, extensions as $$
declare
  c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
  c_anon constant text := 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
  v_secret text; c jsonb; v_final uuid; v_sid text; v_who text; v_head text; v_body text; v_sum text; it jsonb; v_n int := 0; v_total int;
begin
  begin
    c := public.ct_two_stage();
    if c is null or not public.approval_slack_on('cost_transfer') then return; end if;
    v_final := (c ->> 'final')::uuid;
    if split_part(coalesce(p_actor, ''), ':', 1) = v_final::text then return; end if;
    select value into v_secret from public.app_secrets where key = 'notify_slack_secret';
    if coalesce(btrim(v_secret), '') = '' then return; end if;
    select slack_user_id into v_sid from public.user_slack where user_id = v_final;
    v_who := regexp_replace(coalesce(p_actor, ''), '^[0-9a-f-]{36}:', '');
    v_head := case when p_op = 'add' then '⚠️ *直接登録（承認なし）｜店舗間移動*' else '↩️ *取り消し（反映済みの移動）｜店舗間移動*' end;
    v_sum := coalesce(nullif(public.approval_slack_esc(p ->> 'from', 30), ''), '-') || ' → ' || coalesce(nullif(public.approval_slack_esc(p ->> 'to', 30), ''), '-')
      || '　' || public.approval_slack_yen(case when (p ->> 'total') ~ '^-?\d+(\.\d+)?$' then (p ->> 'total')::numeric else 0 end);
    v_body := v_head || E'\n*' || v_sum || E'*\n移動日 ' || coalesce(nullif(replace(substr(p ->> 'date', 6, 5), '-', '/'), ''), '-');
    v_total := jsonb_array_length(case when jsonb_typeof(p -> 'items') = 'array' then p -> 'items' else '[]'::jsonb end);
    for it in select value from jsonb_array_elements(case when jsonb_typeof(p -> 'items') = 'array' then p -> 'items' else '[]'::jsonb end) loop
      v_n := v_n + 1; exit when v_n > 10;
      v_body := v_body || E'\n• ' || public.approval_slack_esc(it ->> 'item', 40) || '　'
        || public.approval_slack_yen(case when (it ->> 'amount') ~ '^-?\d+(\.\d+)?$' then (it ->> 'amount')::numeric else 0 end);
    end loop;
    if v_total > 10 then v_body := v_body || E'\nほか ' || (v_total - 10) || ' 品目'; end if;
    v_body := v_body || E'\n' || case when p_op = 'add' then '登録' else '取り消し' end || '：' || coalesce(nullif(public.approval_slack_esc(v_who, 30), ''), '-')
      || '　' || to_char(now() at time zone 'Asia/Tokyo', 'MM/DD HH24:MI')
      || E'\n' || case when v_sid ~ '^[UW][A-Z0-9]{6,}$' then '<@' || v_sid || '> ' else '' end || '確認をお願いします'
      || E'\n<https://mirai-oss.github.io/ns-portal/portal.html?open=keiei-pl|PL管理を開く>';
    perform net.http_post(
      url := c_fn,
      headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c_anon, 'Authorization', 'Bearer ' || c_anon, 'x-notify-secret', btrim(v_secret)),
      body := jsonb_build_object('action', 'send', 'notification_id', gen_random_uuid(), 'channel_key', 'hq.approval',
        'text', case when p_op = 'add' then '⚠️ 直接登録（承認なし）｜店舗間移動　' else '↩️ 取り消し｜店舗間移動　' end || v_sum,
        'blocks', jsonb_build_array(jsonb_build_object('type', 'section', 'text', jsonb_build_object('type', 'mrkdwn', 'text', left(v_body, 2900)))),
        'event', 'cost_transfer_' || case when p_op = 'add' then 'direct_add' else 'cancel' end, 'source', 'db:approval_slack'),
      timeout_milliseconds := 30000);
  exception when others then
    raise warning 'approval_slack_direct: %', sqlerrm;
  end;
end $$;
-- 管理システムに登録している人（在職）なら誰でも、仕入れ移動の申請フォームを開けるようにする
create or replace function public.cost_transfer_request_link() returns text
language plpgsql stable security definer set search_path = public as $$
declare v text;
begin
  if not exists (select 1 from public.users where id = auth.uid() and is_active) then raise exception 'forbidden'; end if;
  select value into v from public.app_secrets where key = 'cost_transfer_form_token';
  if coalesce(btrim(v), '') = '' then raise exception '申請フォームが準備されていません。本部に連絡してください'; end if;
  return btrim(v);
end $$;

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
  -- 2026-12-01: 承認を通らない登録は、承認チャンネルに知らせる（失敗しても登録はそのまま）
  perform public.approval_slack_direct('add', jsonb_build_object('date', p_date, 'from', btrim(p_from), 'to', btrim(p_to), 'total', v_total, 'items', p_items), v_actor);
  return jsonb_build_object('ok', true, 'id', v_ids[1], 'ids', to_jsonb(v_ids), 'count', array_length(v_ids, 1), 'total', v_total, 'date', p_date, 'fromStore', p_from, 'toStore', p_to);
end $function$;

CREATE OR REPLACE FUNCTION public.cost_transfer_cancel(p_id text, p_actor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare sc jsonb := public._pl_scope(p_actor); v_actor text := sc->>'actor'; n int; v_info jsonb;
begin
  if sc->>'kind' = 'none' then return jsonb_build_object('ok', false, 'error', '店舗間の仕入れ移動の取り消しは社長・本部のみ行えます'); end if;
  if coalesce(btrim(p_id), '') = '' then return jsonb_build_object('ok', false, 'error', 'idが指定されていません'); end if;
  perform set_config('app.actor', v_actor, true);
  -- 2026-12-01: 知らせるために、消す前の内容を控える
  begin v_info := public.ct_direct_info(btrim(p_id)); exception when others then v_info := null; end;
  update public.pl_entries set deleted_at = now(), updated_at = now(), updated_by = v_actor
    where deleted_at is null and memo like '店舗間移動:' || btrim(p_id) || ':%';
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('ok', false, 'error', '対象の移動が見つかりません（既に取り消し済みの可能性があります）'); end if;
  perform public.approval_slack_direct('cancel', coalesce(v_info, jsonb_build_object('id', btrim(p_id))), v_actor);
  return jsonb_build_object('ok', true, 'deleted', n);
end $function$;

do $$
declare f text;
begin
  foreach f in array array['ct_direct_info(text)', 'approval_slack_direct(text,jsonb,text)', 'cost_transfer_request_link()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
end $$;
grant execute on function public.cost_transfer_request_link() to authenticated, service_role;
notify pgrst, 'reload schema';
commit;
