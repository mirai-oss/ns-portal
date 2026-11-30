-- 店舗追加フォームと進み具合（担当F／2026-11-30）
-- 社長の OK の後に適用する。実データ（委託先・金額・通知先の ID など）はこのファイルに書かない。
--
-- できること
--   smv2_req_save / get / cancel   入力の下書き（パスワードは保存しない。入っていたら拒否）
--   smv2_req_preview               登録の下見（何も残らない）
--   smv2_req_register              営業前で登録（既存の smv2_add_store を使う）＋天気の座標＋レジのログイン情報を社内情報管理へ
--   smv2_req_attach                添付（契約書は info.documents へ／手順の動画は非公開の入れ物へ）
--   smv2_req_save_property         賃貸借の読み取り結果を、確認後に社内情報管理の物件へ（その店舗に物件が無いときだけ）
--   smv2_req_progress              店舗ごとの進み具合（データから分かる手順は自動で判定）
--   smv2_req_check                 手で確認する手順の「済」
--   smv2_req_open                  営業開始（精算の登録と、精算対象の店舗数の上限を確認してから）
-- 呼べる人: ログインした本部・社長・マスター（smv2_require_store_admin）。anon と service_role の API からは呼べない。
--
-- 【この変更の戻し方】
--   drop function public.smv2_req_save(uuid, jsonb), public.smv2_req_get(uuid), public.smv2_req_cancel(uuid),
--     public.smv2_req_preview(uuid), public.smv2_req_register(uuid, jsonb), public.smv2_req_attach(uuid, text, text, text, text, bigint),
--     public.smv2_req_save_property(uuid, jsonb), public.smv2_req_progress(), public.smv2_req_check(uuid, text, boolean),
--     public.smv2_req_open(uuid), public.smv2_req_notified(uuid, text);
--   drop policy store_add_videos_insert on storage.objects; drop policy store_add_videos_select on storage.objects;
--   drop policy store_add_documents_insert on storage.objects;
--   表（store_add_requests / store_add_files / store_add_checks）と入れ物 store-add-videos は、中身が 0 件のときだけ削除する。

begin;

-- ※店舗の ID を持つ列は added_store という名前にする（smv2_undo_add_store の「データが付いた」判定に数えないため）
create table if not exists public.store_add_requests (
  id               uuid primary key default gen_random_uuid(),
  status           text not null default 'draft' check (status in ('draft','registered','cancelled')),
  payload          jsonb not null default '{}'::jsonb,
  added_store      uuid,
  slack_ts         text,
  created_by       uuid,
  created_by_label text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  registered_at    timestamptz
);
create table if not exists public.store_add_files (
  id          uuid primary key default gen_random_uuid(),
  request_id  uuid not null references public.store_add_requests(id) on delete cascade,
  kind        text not null check (kind in ('lease','consign','other','video')),
  bucket      text not null,
  path        text not null,
  file_name   text,
  mime_type   text,
  size_bytes  bigint,
  document_id uuid,
  created_by  uuid,
  created_at  timestamptz not null default now(),
  unique (bucket, path)
);
create table if not exists public.store_add_checks (
  added_store   uuid not null,
  step_key      text not null,
  done_by       uuid,
  done_by_label text,
  done_at       timestamptz not null default now(),
  primary key (added_store, step_key)
);
alter table public.store_add_requests enable row level security;
alter table public.store_add_files    enable row level security;
alter table public.store_add_checks   enable row level security;
revoke all on public.store_add_requests, public.store_add_files, public.store_add_checks from public, anon, authenticated;

create or replace function public.smv2_req_label() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select u.name from public.users u where u.id = auth.uid()), '管理者')
$$;

create or replace function public.smv2_req_check_payload(p jsonb) returns void
language plpgsql immutable set search_path = public as $$
begin
  if p is null or jsonb_typeof(p) <> 'object' then raise exception '入力の形が正しくありません'; end if;
  if jsonb_path_exists(p, '$.**.password') or jsonb_path_exists(p, '$.**.secret') then
    raise exception 'パスワードは下書きに保存できません';
  end if;
  if length(p::text) > 60000 then raise exception '入力が長すぎます'; end if;
end $$;

create or replace function public.smv2_req_save(p_id uuid, p_payload jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  perform public.smv2_require_store_admin();
  perform public.smv2_req_check_payload(p_payload);
  if p_id is null then
    insert into public.store_add_requests (payload, created_by, created_by_label)
    values (p_payload, auth.uid(), public.smv2_req_label()) returning id into v_id;
  else
    update public.store_add_requests set payload = p_payload, updated_at = now()
     where id = p_id and status = 'draft' returning id into v_id;
    if v_id is null then raise exception 'この下書きは見つからないか、すでに登録されています'; end if;
  end if;
  return v_id;
end $$;

create or replace function public.smv2_req_get(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  perform public.smv2_require_store_admin();
  select jsonb_build_object('id', r.id, 'status', r.status, 'payload', r.payload, 'store_id', r.added_store, 'slack_ts', r.slack_ts,
           'created_by_label', r.created_by_label, 'registered_at', r.registered_at,
           'info_corporation_id', (select i.corporation_id from info.stores i where i.hub_store_id = r.added_store),
           'files', coalesce((select jsonb_agg(jsonb_build_object('kind', f.kind, 'bucket', f.bucket, 'path', f.path,
                      'file_name', f.file_name, 'document_id', f.document_id) order by f.created_at)
                    from public.store_add_files f where f.request_id = r.id), '[]'::jsonb))
    into v from public.store_add_requests r where r.id = p_id;
  if v is null then raise exception '見つかりません'; end if;
  return v;
end $$;

create or replace function public.smv2_req_cancel(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.smv2_require_store_admin();
  update public.store_add_requests set status = 'cancelled', updated_at = now() where id = p_id and status = 'draft';
  if not found then raise exception '取り消せるのは下書きだけです'; end if;
end $$;

create or replace function public.smv2_req_preview(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_p jsonb;
begin
  perform public.smv2_require_store_admin();
  select payload into v_p from public.store_add_requests where id = p_id and status = 'draft';
  if v_p is null then raise exception 'この下書きは見つからないか、すでに登録されています'; end if;
  return public.smv2_add_store(v_p->'core', false);
end $$;

-- 登録。p_login = {"service":"", "url":"", "username":"", "password":""}（保存先は社内情報管理だけ。下書きには残さない）
create or replace function public.smv2_req_register(p_id uuid, p_login jsonb default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_req public.store_add_requests%rowtype; v_res jsonb; v_store uuid; v_info uuid; v_info_corp uuid; v_cred uuid;
  v_name text; v_lat numeric; v_lon numeric; v_user text; v_pass text; v_url text; v_service text; v_saved boolean := false;
begin
  perform public.smv2_require_store_admin();
  select * into v_req from public.store_add_requests where id = p_id for update;
  if not found or v_req.status <> 'draft' then raise exception 'この下書きは見つからないか、すでに登録されています'; end if;

  v_res := public.smv2_add_store(v_req.payload->'core', true);
  v_store := (v_res->>'store_id')::uuid;
  v_name := v_res->>'name';
  select id, corporation_id into v_info, v_info_corp from info.stores where hub_store_id = v_store;

  if coalesce(v_req.payload#>>'{weather,lat}', '') ~ '^-?\d+(\.\d+)?$' and coalesce(v_req.payload#>>'{weather,lon}', '') ~ '^-?\d+(\.\d+)?$' then
    v_lat := (v_req.payload#>>'{weather,lat}')::numeric; v_lon := (v_req.payload#>>'{weather,lon}')::numeric;
    update public.stores set weather_lat = v_lat, weather_lon = v_lon where id = v_store;
  end if;

  v_user := nullif(btrim(coalesce(p_login->>'username','')), '');
  v_pass := nullif(coalesce(p_login->>'password',''), '');
  v_url  := nullif(btrim(coalesce(p_login->>'url','')), '');
  if v_user is not null or v_pass is not null or v_url is not null then
    v_service := coalesce(nullif(btrim(coalesce(p_login->>'service','')), ''), 'レジ') || '（' || v_name || '）';
    insert into info.credentials (corporation_id, category, service_name, login_url, username, memo)
    values (v_info_corp, 'レジ・決済', v_service, v_url, v_user, '店舗追加フォームから登録') returning id into v_cred;
    if v_pass is not null then
      insert into info.credential_secrets (credential_id, secret) values (v_cred, v_pass);
    end if;
    insert into info.credential_stores (credential_id, store_id) values (v_cred, v_info);
    v_saved := true;
  end if;

  update public.store_add_requests set status = 'registered', added_store = v_store, registered_at = now(), updated_at = now()
   where id = p_id;
  return jsonb_build_object('store_id', v_store, 'store_no', v_res->>'store_no', 'name', v_name, 'form', v_res->>'form',
    'info_corporation_id', v_info_corp, 'login_saved', v_saved);
end $$;

create or replace function public.smv2_req_attach(p_id uuid, p_kind text, p_path text, p_name text, p_mime text, p_size bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_req public.store_add_requests%rowtype; v_info uuid; v_corp uuid; v_name text; v_bucket text; v_prefix text; v_doc uuid;
begin
  perform public.smv2_require_store_admin();
  select * into v_req from public.store_add_requests where id = p_id;
  if not found or v_req.status <> 'registered' then raise exception '添付は、店舗の登録の後に行います'; end if;
  if p_kind not in ('lease','consign','other','video') then raise exception '添付の種類が正しくありません'; end if;
  select id, corporation_id, name into v_info, v_corp, v_name from info.stores where hub_store_id = v_req.added_store;
  if v_info is null then raise exception '店舗が見つかりません'; end if;
  if p_kind = 'video' then v_bucket := 'store-add-videos'; v_prefix := p_id::text || '/';
  else v_bucket := 'documents'; v_prefix := v_corp::text || '/store-add/' || p_id::text || '/'; end if;
  if p_path is null or position(v_prefix in p_path) <> 1 then raise exception '保存場所が正しくありません'; end if;
  if not exists (select 1 from storage.objects o where o.bucket_id = v_bucket and o.name = p_path) then
    raise exception 'ファイルのアップロードが確認できません';
  end if;
  if p_kind <> 'video' then
    insert into info.documents (corporation_id, store_id, title, kind, file_path, mime_type, size_bytes)
    values (v_corp, v_info,
      v_name || ' ' || case p_kind when 'lease' then '賃貸借契約書' when 'consign' then '業務委託契約書' else coalesce(p_name, '書類') end,
      case p_kind when 'lease' then '賃貸契約書' when 'consign' then '取引契約書' else 'その他' end,
      p_path, p_mime, p_size) returning id into v_doc;
  end if;
  insert into public.store_add_files (request_id, kind, bucket, path, file_name, mime_type, size_bytes, document_id, created_by)
  values (p_id, p_kind, v_bucket, p_path, p_name, p_mime, p_size, v_doc, auth.uid());
  return jsonb_build_object('document_id', v_doc);
end $$;

create or replace function public.smv2_req_save_property(p_id uuid, p_fields jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_req public.store_add_requests%rowtype; v_info uuid; v_corp uuid; v_doc uuid; v_id uuid;
  d text := '^\d{4}-\d{2}-\d{2}$';
begin
  perform public.smv2_require_store_admin();
  select * into v_req from public.store_add_requests where id = p_id and status = 'registered';
  if not found then raise exception '登録済みの店舗が対象です'; end if;
  select id, corporation_id into v_info, v_corp from info.stores where hub_store_id = v_req.added_store;
  perform pg_advisory_xact_lock(hashtext('smv2_req_property' || p_id::text));
  if exists (select 1 from info.properties where store_id = v_info) then
    raise exception 'この店舗の物件はすでに登録されています。直すときは社内情報管理の「物件・契約」で行ってください';
  end if;
  select document_id into v_doc from public.store_add_files where request_id = p_id and kind = 'lease' order by created_at desc limit 1;
  insert into info.properties (corporation_id, store_id, management_company, mgmt_phone, mgmt_contact, rent, tsubo, contract_type,
    contract_date, renewal_date, deposit, amortization, landlord_name, landlord_phone, memo, document_id)
  values (v_corp, v_info, nullif(p_fields->>'management_company',''), nullif(p_fields->>'mgmt_phone',''), nullif(p_fields->>'mgmt_contact',''),
    case when p_fields->>'rent' ~ '^\d{1,9}$' then (p_fields->>'rent')::bigint end,
    case when p_fields->>'tsubo' ~ '^\d{1,4}(\.\d+)?$' then (p_fields->>'tsubo')::numeric end,
    nullif(p_fields->>'contract_type',''),
    case when p_fields->>'contract_date' ~ d then (p_fields->>'contract_date')::date end,
    case when p_fields->>'renewal_date' ~ d then (p_fields->>'renewal_date')::date end,
    nullif(p_fields->>'deposit',''), nullif(p_fields->>'amortization',''), nullif(p_fields->>'landlord_name',''),
    nullif(p_fields->>'landlord_phone',''), nullif(p_fields->>'memo',''), v_doc)
  returning id into v_id;
  return v_id;
end $$;

-- 精算の対象にできる店舗数の上限（経営ダッシュボードの精算→PL の取り込みが読める数）。直したら app_settings の値を上げる
create or replace function public.smv2_req_settle_limit() returns int
language sql stable security definer set search_path = public as $$
  select coalesce((select (value #>> '{}')::int from public.app_settings where key = 'store_add.max_settle_stores'), 6)
$$;

create or replace function public.smv2_req_progress() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  r record; v_steps jsonb; v_stores jsonb := '[]'::jsonb; v_i record; v_form text; v_bc boolean;
  v_days int; v_last date; v_op uuid; v_regtype text; v_payee boolean;
  f_login boolean; f_lease boolean; f_prop boolean; f_settle boolean; f_card boolean; f_bank boolean; f_rent boolean;
begin
  perform public.smv2_require_store_admin();
  for r in
    select l.store_id, l.form, l.created_at, s.name, s.display_name, s.store_no, s.is_active, s.seisan_target,
           s.seisan_pl_categories_target, q.id as request_id, q.payload, q.slack_ts
      from public.store_add_logs l
      join public.stores s on s.id = l.store_id
      left join public.store_add_requests q on q.added_store = l.store_id and q.status = 'registered'
     where l.undone_at is null order by l.created_at desc
  loop
    v_form := r.form; v_bc := v_form in ('B','C'); v_regtype := r.payload#>>'{register,type}';
    select i.id, i.corporation_id into v_i from info.stores i where i.hub_store_id = r.store_id;
    f_login := exists (select 1 from info.credential_stores cs join info.credentials c on c.id = cs.credential_id
                        where cs.store_id = v_i.id and c.category = 'レジ・決済');
    f_lease := exists (select 1 from info.documents d where d.store_id = v_i.id and d.kind = '賃貸契約書');
    f_prop  := exists (select 1 from info.properties p where p.store_id = v_i.id);
    f_settle := exists (select 1 from public.settle_stores t where t.store_id = r.store_id);
    select o.operator_entity_id into v_op from public.store_operation_relations o
     where o.store_id = r.store_id order by o.effective_from desc limit 1;
    v_payee := case v_form
      when 'C' then exists (select 1 from public.vendor_bank_accounts b where b.vendor_id = v_op and coalesce(b.is_current, true))
      when 'B' then exists (select 1 from public.corporation_bank_accounts b where b.corporation_id = v_op and coalesce(b.is_current, true))
      else false end;
    select count(*), max(k.date) into v_days, v_last from public.kd_daily_store_full k where k.store_id = r.store_id and k.net_sales > 0;
    f_card := exists (select 1 from public.ar_receivables a where a.store_id = r.store_id);
    f_bank := exists (select 1 from public.bank_accounts b where b.store_id = r.store_id)
           or exists (select 1 from public.bank_account_store_periods p where p.store_id = r.store_id);
    f_rent := exists (select 1 from public.pl_entries p where p.store_id = r.store_id and p.deleted_at is null and p.item like '%家賃%');

    -- [段階, キー, 手順, 担当, 自動か, 済か, メモ, 対象か]
    select jsonb_agg(jsonb_build_object('stage', t.stage, 'key', t.k, 'label', t.label, 'owner', t.owner,
             'mode', case when t.auto then 'auto' else 'hand' end,
             'done', case when t.auto then t.done else c.step_key is not null end,
             'memo', case when not t.auto and c.step_key is not null
                       then to_char(c.done_at at time zone 'Asia/Tokyo', 'MM/DD') || ' ' || coalesce(c.done_by_label, '') else t.memo end)
           order by t.ord)
      into v_steps
      from (values
        (1, 1, 'input', '登録内容の入力と確認', '社長・本部', true, true, to_char(r.created_at at time zone 'Asia/Tokyo', 'MM/DD'), true),
        (2, 2, 'store', '店舗の登録（営業前）', '担当F', true, true, '店舗番号 ' || r.store_no, true),
        (3, 2, 'info', '社内情報管理への登録', '担当F', true, v_i.id is not null, '', true),
        (4, 3, 'login', 'レジのログイン情報の保存', '本部', true, f_login, case when f_login then '社内情報管理にあります' else '社内情報管理にありません' end, true),
        (5, 3, 'lease_doc', '賃貸借契約書の添付', '本部', true, f_lease, case when f_lease then '' else '書類がありません' end, true),
        (6, 3, 'property', '物件・賃貸借の登録（読み取り結果の確認）', '本部', true, f_prop, case when f_prop then '' else '物件の登録がありません' end, true),
        (7, 3, 'settle', '精算の条件の登録', '担当C', true, f_settle, case when f_settle then '登録あり' else '登録がありません' end, v_bc),
        (8, 3, 'payee', '委託先の振込先口座の登録', '社長', true, v_payee, case when v_payee then '登録あり' else '登録が見つかりません' end, v_bc),
        (9, 3, 'program', '新しいレジの取り込みプログラムの作成', '担当D', false, false, '手順の動画をもとに作ります', coalesce(v_regtype = 'other', false)),
        (10, 3, 'sales', 'レジの売上の取り込み', '担当D', true, v_days > 0, case when v_days > 0 then to_char(v_last, 'MM/DD') || ' 分まで ' || v_days || ' 日分' else 'まだありません' end, true),
        (11, 3, 'daily_auto', '毎朝の自動取り込みの確認', '担当D', false, false, '', true),
        (12, 3, 'sheet', '「分析対象店舗」シートに追加', '担当D', false, false, '無いとダッシュボードに売上が出ません', true),
        (13, 3, 'card', 'カード端末の追加と取り込み（Mac mini）', '担当C', true, f_card, case when f_card then 'カード入金の取り込みあり' else 'カード入金がまだありません' end, true),
        (14, 3, 'bank', '入金の口座と店舗の紐付け', '銀行台帳の担当', true, f_bank, case when f_bank then '紐付けあり' else '紐付いた口座がありません' end, true),
        (15, 3, 'rent', '家賃をPLに反映', '担当A', true, f_rent, case when f_rent then '' else '家賃の明細がありません' end, true),
        (16, 3, 'group', '勤怠・シフト・給与・仕入れ・口コミの設定', '担当B・D', false, false, '', v_form in ('A','B')),
        (17, 4, 'active', '営業中にする', '担当F', true, r.is_active, '', true),
        (18, 4, 'flags', '精算の設定をオン', '担当F', true,
              coalesce(r.seisan_pl_categories_target, false) and (v_form = 'B' or coalesce(r.seisan_target, false)), '', v_bc),
        (19, 5, 'dashboard', '経営ダッシュボードに表示', '担当A', false, false, '', true),
        (20, 5, 'report', '全店舗日報に載る', '担当A', false, false, '', true),
        (21, 5, 'invoices', '請求書・カードの処理', '担当C', false, false, '', v_bc)
      ) as t(ord, stage, k, label, owner, auto, done, memo, applies)
      left join public.store_add_checks c on c.added_store = r.store_id and c.step_key = t.k
     where t.applies;

    v_stores := v_stores || jsonb_build_object('store_id', r.store_id, 'name', r.name, 'store_no', r.store_no, 'form', v_form,
      'is_active', r.is_active, 'request_id', r.request_id, 'slack_ts', r.slack_ts, 'has_settle', f_settle, 'steps', v_steps);
  end loop;

  return jsonb_build_object(
    'stores', v_stores,
    'drafts', coalesce((select jsonb_agg(jsonb_build_object('id', q.id, 'name', q.payload#>>'{core,name}', 'form', q.payload#>>'{core,form}',
                 'by', q.created_by_label, 'updated_at', q.updated_at) order by q.updated_at desc)
               from public.store_add_requests q where q.status = 'draft'), '[]'::jsonb),
    'settle_limit', public.smv2_req_settle_limit(),
    'settle_count', (select count(*) from public.stores where seisan_pl_categories_target));
end $$;

create or replace function public.smv2_req_check(p_store_id uuid, p_key text, p_done boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.smv2_require_store_admin();
  if p_key not in ('program','daily_auto','sheet','group','dashboard','report','invoices') then
    raise exception 'この手順はデータから自動で判定します';
  end if;
  if not exists (select 1 from public.store_add_logs where store_id = p_store_id and undone_at is null) then
    raise exception '対象の店舗ではありません';
  end if;
  if p_done then
    insert into public.store_add_checks (added_store, step_key, done_by, done_by_label)
    values (p_store_id, p_key, auth.uid(), public.smv2_req_label()) on conflict do nothing;
  else
    delete from public.store_add_checks where added_store = p_store_id and step_key = p_key;
  end if;
end $$;

create or replace function public.smv2_req_open(p_store_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_form text; v_n int;
begin
  perform public.smv2_require_store_admin();
  perform pg_advisory_xact_lock(hashtext('smv2_req_open'));
  select form into v_form from public.store_add_logs where store_id = p_store_id and undone_at is null;
  if v_form is null then raise exception '対象の店舗ではありません'; end if;
  if v_form in ('B','C') then
    if not exists (select 1 from public.settle_stores where store_id = p_store_id) then
      raise exception '先に精算の条件の登録（担当C）が必要です';
    end if;
    select count(*) into v_n from public.stores where seisan_pl_categories_target and id <> p_store_id;
    if v_n + 1 > public.smv2_req_settle_limit() then
      raise exception '精算の対象店舗が上限（%店）を超えます。担当Aの経営ダッシュボードの修正が先に必要です', public.smv2_req_settle_limit();
    end if;
  end if;
  return public.smv2_set_store_start(p_store_id, true);
end $$;

create or replace function public.smv2_req_notified(p_id uuid, p_ts text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.smv2_require_store_admin();
  update public.store_add_requests set slack_ts = p_ts, updated_at = now() where id = p_id and status = 'registered';
end $$;

revoke all on function public.smv2_req_label()                from public, anon, authenticated, service_role;
revoke all on function public.smv2_req_check_payload(jsonb)   from public, anon, authenticated, service_role;
revoke all on function public.smv2_req_settle_limit()         from public, anon, authenticated, service_role;
do $$
declare f text;
begin
  foreach f in array array['smv2_req_save(uuid, jsonb)','smv2_req_get(uuid)','smv2_req_cancel(uuid)','smv2_req_preview(uuid)',
    'smv2_req_register(uuid, jsonb)','smv2_req_attach(uuid, text, text, text, text, bigint)','smv2_req_save_property(uuid, jsonb)',
    'smv2_req_progress()','smv2_req_check(uuid, text, boolean)','smv2_req_open(uuid)','smv2_req_notified(uuid, text)'] loop
    execute format('revoke all on function public.%s from public, anon, service_role', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- 添付の入れ物と、アップロードできる人
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('store-add-videos', 'store-add-videos', false, 52428800, array['video/mp4','video/quicktime','video/webm'])
on conflict (id) do nothing;
drop policy if exists store_add_videos_insert on storage.objects;
create policy store_add_videos_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'store-add-videos' and public.store_master_can_edit());
drop policy if exists store_add_videos_select on storage.objects;
create policy store_add_videos_select on storage.objects for select to authenticated
  using (bucket_id = 'store-add-videos' and public.store_master_can_edit());
-- 契約書: 社内情報管理の書類の入れ物のうち「<会社>/store-add/」の下だけ、本部・社長・マスターが追加できる（読むのは今までの権限のまま）
drop policy if exists store_add_documents_insert on storage.objects;
create policy store_add_documents_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'documents' and (storage.foldername(name))[2] = 'store-add' and public.store_master_can_edit());

-- 13 番（フォームより前に追加した店舗）の、記録で確認できている手順
insert into public.store_add_checks (added_store, step_key, done_by_label)
select l.store_id, k, '記録から' from public.store_add_logs l join public.stores s on s.id = l.store_id,
       unnest(array['sheet','dashboard']) k
 where l.undone_at is null and s.store_no = '13'
on conflict do nothing;

commit;
