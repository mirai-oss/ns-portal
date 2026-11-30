-- 2026-11-30_hire_identity.sql の戻し（追加した 2 列は残す。使わなくなるだけ）
begin;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.register_via_invite(text,text,text,text,text,date,text,text,text,text,text,text,date,jsonb,text)'::regprocedure);
  if position('/*hire-id*/' in d) = 0 then return; end if;
  v_old := $o$    raise exception '招待リンクが無効か期限切れです。本部までお問い合わせください';
  end if;
  /*hire-id*/ if v.applicant_id is not null and v.verified_at is null and public.invite_expected_phone4(v.applicant_id, v.applicant_phone) is not null then
    raise exception '本人の確認（応募時の電話番号の下4桁）がまだです。招待リンクを開き直してください';
  end if;
$o$;
  v_new := $n$    raise exception '招待リンクが無効か期限切れです。本部までお問い合わせください';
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
  if position('/*hire-id*/' in d) = 0 then return; end if;
  v_old := $o$/*hire-id*/ 'この度は面接$o$;
  v_new := $n$'{name}さん' || E'\n\n'
    || 'この度は面接$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.join_invite_message (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.join_guide_message(uuid)'::regprocedure);
  if position('/*hire-id*/' in d) = 0 then return; end if;
  v_old := $o$/*hire-id*/ '入社登録の手続き$o$;
  v_new := $n$'{name}さん' || E'\n\n'
    || '入社登録の手続き$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.join_guide_message (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.recruit_daily_targets(text)'::regprocedure);
  if position('/*hire-id*/' in d) = 0 then return; end if;
  v_old := $o$'text', /*hire-id*/ 'お世話に$o$;
  v_new := $n$'text', a.name || 'さん' || E'\n\n'
             || 'お世話に$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.recruit_daily_targets (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.line_intake_user(text,text,text)'::regprocedure);
  if position('/*hire-id*/' in d) = 0 then return; end if;
  v_old := $o$v_welcome := /*hire-id*/ E'🐔 入社登録が完了しました！$o$;
  v_new := $n$v_welcome := '🐔 ' || v_uname || E'さん\n\n入社登録が完了しました！$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.line_intake_user (1)'; end if;
  d := replace(d, v_old, v_new);
  v_old := $o$'reply', 'LINE連携が完了しました。$o$;
  v_new := $n$'reply', v_uname || 'さん、LINE連携が完了しました。$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.line_intake_user (2)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.line_intake(text,text,text,text,timestamp with time zone)'::regprocedure);
  if position('/*hire-id*/' in d) = 0 then return; end if;
  v_old := $o$then /*hire-id*/ '連携が完了しました。$o$;
  v_new := $n$then v_name || 'さん、連携が完了しました。$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.line_intake (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

drop function if exists public.get_invite_info(text, text);

CREATE OR REPLACE FUNCTION public.get_invite_info(p_token text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v invitations%rowtype;
  a applicants%rowtype;
  v_ans jsonb := '{}'::jsonb;
begin
  select * into v from invitations where token = p_token;
  if not found then return json_build_object('ok', false, 'reason', 'notfound'); end if;
  if v.used_at is not null then return json_build_object('ok', false, 'reason', 'used'); end if;
  if v.expires_at < now() then return json_build_object('ok', false, 'reason', 'expired'); end if;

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
    'applicant_name', v.applicant_name,
    'applicant_phone', coalesce(v.applicant_phone, a.phone),
    'applicant_answers', v_ans,                      -- v2.6.32 応募時の回答
    'skip_smaregi', coalesce(v.skip_smaregi, false));
end $function$;
grant execute on function public.get_invite_info(text) to anon, authenticated, service_role;
drop function if exists public.invite_expected_phone4(uuid, text);

update app_settings set value = jsonb_set(value, '{done_text}', to_jsonb(E'{name}さん\n\n' || (value ->> 'done_text'))), updated_at = now()
 where key = 'join_guide' and value ? 'done_text' and value ->> 'done_text' !~ '\{name\}';
update app_settings set value = jsonb_set(value, '{text}', to_jsonb('{name}さん、' || (value ->> 'text'))), updated_at = now()
 where key = 'recruit_line_autoform' and value ->> 'text' !~ '\{name\}';

notify pgrst, 'reload schema';

commit;
