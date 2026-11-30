-- =============================================================
-- 2026-11-30 入社の第 2 弾（担当D・社長指示）: 違う人に案内が届いても困らないようにする
--   ① 応募者への招待は、応募時の電話番号の下 4 桁が合うまで中身を返さない・登録もできない（10 回間違えると使えなくなる）
--   ③ LINE の案内文から氏名を外す（招待・入社案内・面接の前日・連携の返事）
--   ★ 先に nippo の画面（入社フォームの下 4 桁の入力）を公開してから適用する。戻し: 2026-11-30_hire_identity_rollback.sql
-- =============================================================
begin;

alter table public.invitations add column if not exists verify_fail_count int not null default 0, add column if not exists verified_at timestamptz;

create or replace function public.invite_expected_phone4(p_applicant uuid, p_phone text)
 returns text language sql stable security definer set search_path to 'public'
as $function$
  select case when length(x.d) >= 4 then right(x.d, 4) end
    from (select regexp_replace(translate(coalesce(nullif(btrim(coalesce(p_phone, '')), ''), (select a.phone from applicants a where a.id = p_applicant), ''),
                                '０１２３４５６７８９', '0123456789'), '\D', '', 'g') as d) x
$function$;
revoke all on function public.invite_expected_phone4(uuid, text) from public, anon, authenticated;

drop function if exists public.get_invite_info(text);

CREATE OR REPLACE FUNCTION public.get_invite_info(p_token text, p_phone4 text DEFAULT NULL::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v invitations%rowtype;
  a applicants%rowtype;
  v_ans jsonb := '{}'::jsonb;
  v_expect text; v_given text; v_hide boolean := false;
begin
  select * into v from invitations where token = p_token;
  if not found then return json_build_object('ok', false, 'reason', 'notfound'); end if;
  if v.used_at is not null then return json_build_object('ok', false, 'reason', 'used'); end if;
  if v.expires_at < now() then return json_build_object('ok', false, 'reason', 'expired'); end if;

  -- 2026-11-30: 応募者への招待は、応募時の電話番号の下 4 桁を確かめてから中身を返す（違う人に届いても、氏名・電話番号が見えない・登録できない）
  if v.applicant_id is not null then
    v_expect := public.invite_expected_phone4(v.applicant_id, v.applicant_phone);
    if v_expect is null then
      v_hide := true;                                     -- 確かめる番号が無い: 個人の情報は入れずに返す
    else
      if v.verify_fail_count >= 10 then return json_build_object('ok', false, 'reason', 'locked'); end if;
      v_given := regexp_replace(translate(coalesce(p_phone4, ''), '０１２３４５６７８９', '0123456789'), '\D', '', 'g');
      if v_given = '' then return json_build_object('ok', false, 'reason', 'need_phone'); end if;
      if v_given <> v_expect then
        update invitations set verify_fail_count = verify_fail_count + 1 where id = v.id;
        return json_build_object('ok', false, 'reason', case when v.verify_fail_count + 1 >= 10 then 'locked' else 'wrong_phone' end, 'remaining', greatest(9 - v.verify_fail_count, 0));
      end if;
      update invitations set verified_at = coalesce(verified_at, now()) where id = v.id;
    end if;
  end if;

  -- v2.6.32 応募時の回答を取り出す（本人が書いた内容だけ）
  if v.applicant_id is not null then
    select * into a from applicants where id = v.applicant_id;
    if found then
      select coalesce(jsonb_object_agg(k, val), '{}'::jsonb) into v_ans
        from jsonb_each(coalesce(a.answers, '{}'::jsonb)) as t(k, val)
       where left(k, 1) <> '_'                       -- 内部用のキー
         and k not in ('Indeed状態','Indeed連絡先','応募経路','店舗','求人','勤務地');  -- 社内管理用
    end if;
  end if;

  return json_build_object(
    'ok', true,
    'role', v.role,
    'stores', (select coalesce(json_agg(s.name order by s.sort_order), '[]'::json)
                 from stores s where s.id = any(v.store_ids)),
    'expires_at', v.expires_at,
    'join_form', (select value from app_settings where key = 'join_form'),
    'smaregi_staff_id', v.smaregi_staff_id,
    'smaregi_staff_name', v.smaregi_staff_name,
    'smaregi_staff_kana', v.smaregi_staff_kana,
    'applicant_name', case when v_hide then null else v.applicant_name end,
    'applicant_phone', case when v_hide then null else coalesce(v.applicant_phone, a.phone) end,
    'applicant_answers', case when v_hide then '{}'::jsonb else v_ans end,                      -- v2.6.32 応募時の回答
    'skip_smaregi', coalesce(v.skip_smaregi, false));
end $function$;
grant execute on function public.get_invite_info(text, text) to anon, authenticated, service_role;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.register_via_invite(text,text,text,text,text,date,text,text,text,text,text,text,date,jsonb,text)'::regprocedure);
  if position('/*hire-id*/' in d) > 0 then return; end if;
  v_old := $o$    raise exception '招待リンクが無効か期限切れです。本部までお問い合わせください';
  end if;
$o$;
  v_new := $n$    raise exception '招待リンクが無効か期限切れです。本部までお問い合わせください';
  end if;
  /*hire-id*/ if v.applicant_id is not null and v.verified_at is null and public.invite_expected_phone4(v.applicant_id, v.applicant_phone) is not null then
    raise exception '本人の確認（応募時の電話番号の下4桁）がまだです。招待リンクを開き直してください';
  end if;
$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.register_via_invite (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.join_invite_message(uuid,text)'::regprocedure);
  if position('/*hire-id*/' in d) > 0 then return; end if;
  v_old := $o$'{name}さん' || E'\n\n'
    || 'この度は面接$o$;
  v_new := $n$/*hire-id*/ 'この度は面接$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.join_invite_message (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.join_guide_message(uuid)'::regprocedure);
  if position('/*hire-id*/' in d) > 0 then return; end if;
  v_old := $o$'{name}さん' || E'\n\n'
    || '入社登録の手続き$o$;
  v_new := $n$/*hire-id*/ '入社登録の手続き$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.join_guide_message (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.recruit_daily_targets(text)'::regprocedure);
  if position('/*hire-id*/' in d) > 0 then return; end if;
  v_old := $o$'text', a.name || 'さん' || E'\n\n'
             || 'お世話に$o$;
  v_new := $n$'text', /*hire-id*/ 'お世話に$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.recruit_daily_targets (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.line_intake_user(text,text,text)'::regprocedure);
  if position('/*hire-id*/' in d) > 0 then return; end if;
  v_old := $o$v_welcome := '🐔 ' || v_uname || E'さん\n\n入社登録が完了しました！$o$;
  v_new := $n$v_welcome := /*hire-id*/ E'🐔 入社登録が完了しました！$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.line_intake_user (1)'; end if;
  d := replace(d, v_old, v_new);
  v_old := $o$'reply', v_uname || 'さん、LINE連携が完了しました。$o$;
  v_new := $n$'reply', 'LINE連携が完了しました。$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.line_intake_user (2)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.line_intake(text,text,text,text,timestamp with time zone)'::regprocedure);
  if position('/*hire-id*/' in d) > 0 then return; end if;
  v_old := $o$then v_name || 'さん、連携が完了しました。$o$;
  v_new := $n$then /*hire-id*/ '連携が完了しました。$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.line_intake (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

update app_settings set value = jsonb_set(value, '{done_text}', to_jsonb(regexp_replace(value ->> 'done_text', '^\{name\}さん\s*', ''))), updated_at = now()
 where key = 'join_guide' and value ->> 'done_text' ~ '^\{name\}さん';
update app_settings set value = jsonb_set(value, '{text}', to_jsonb(replace(value ->> 'text', '{name}さん、', ''))), updated_at = now()
 where key = 'recruit_line_autoform' and value ->> 'text' like '%{name}さん、%';

notify pgrst, 'reload schema';

commit;
