-- 【下書き・まだ流していない】給与明細PDFの一覧を1回で返す関数 payroll_pdf_names（2026-12-17・担当B・担当Dの画面の依頼）
--   背景: 給与画面が、従業員の人数ぶん（87〜202回）保存場所の一覧取得を一度に出し、DBの遅れの一因になった。
--   返すもの: 1行＝1ファイル（user_id・ユーザー別フォルダのあとの名前・checked=true。例 2026-11.pdf／2026-11_101.pdf）。見てはいけない人は1人1行だけ (user_id, null, false)＝画面は「確認できません」と出す。ファイルが無い見てよい人は行なし。中身は読まない・書かない。
--   呼べる人: 給与を見られる人（マスター／labor_cost_view）とサーバー。匿名は不可。権限が無いときは必ず例外（画面は従来の1人ずつに戻る＝害なし）。
--   見てよい人: マスター・サーバーは指定した全員。それ以外は、自分と同じ法人に今所属している人（と本人）だけ。
--   戻し方: 2026-12-17_payroll_pdf_names_DRAFT_ROLLBACK.sql（関数を消すだけ。画面は関数が無ければ従来の形に戻る）。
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
commit;
