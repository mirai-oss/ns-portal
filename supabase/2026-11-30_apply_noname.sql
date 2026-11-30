-- =============================================================
-- 2026-11-30 応募フォームに氏名を表示しない（担当D・社長指示「A」）
--   apply_prefill は氏名を返さない。apply_submit は本人専用の印（p_token）で同じ応募者にまとめる
--   ★ 先にこの SQL、次に nippo の画面（古い画面は今までの呼び方のまま動く）。戻し: 2026-11-30_apply_noname_rollback.sql
-- =============================================================
begin;

drop function if exists public.apply_submit(text, text, text, text, jsonb);

CREATE OR REPLACE FUNCTION public.apply_submit(p_form_key text, p_name text, p_phone text DEFAULT NULL::text, p_email text DEFAULT NULL::text, p_answers jsonb DEFAULT '{}'::jsonb, p_token text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id uuid; f applicant_forms%rowtype; v_dup boolean := false;
  v_prefs jsonb; v_ptxt text; v_ans jsonb;
  t applicants%rowtype; v_tok_other uuid; v_note text;
begin
  select * into f from applicant_forms where key = p_form_key and is_active;
  if not found then raise exception 'フォームが見つかりません'; end if;
  if p_name is null or length(trim(p_name)) = 0 then raise exception '氏名を入力してください'; end if;
  if length(coalesce(p_name,'')) > 100 or length(coalesce(p_phone,'')) > 50
     or length(coalesce(p_email,'')) > 200 or pg_column_size(p_answers) > 100000 then
    raise exception '入力が長すぎます';
  end if;

  v_ans   := coalesce(p_answers,'{}'::jsonb);
  v_prefs := v_ans -> '_面接希望';                 -- v2.6.35 希望日時を取り出す
  if jsonb_typeof(v_prefs) is distinct from 'array' then v_prefs := null; end if;
  v_ptxt  := interview_prefs_text(v_prefs);
  -- 応募者カードで読めるように、日本語の1行も回答に残す
  if v_ptxt is not null then
    v_ans := v_ans || jsonb_build_object('面接の希望日時', v_ptxt);
  end if;

  -- v2.6.30 すでに同じ人がいれば、その人に足す（新しく作らない）
  -- 2026-11-30: 本人専用のリンクから来た回答は、氏名・電話番号・メールのどれかが合えば、その応募者にまとめる。
  --   どれも合わないとき（違う人が開いた可能性）は、元の応募者の情報は変えず、別の応募者として受け付けて知らせる
  if coalesce(p_token, '') ~ '^[0-9a-f]{64}$' then
    select a.* into t from applicant_form_tokens k join applicants a on a.id = k.applicant_id
     where k.token = p_token and a.hired_at is null and a.exited_at is null and a.user_id is null;
    if t.id is not null then
      if (norm_name(p_name) is not null and norm_name(p_name) = norm_name(t.name))
         or (norm_phone(p_phone) is not null and norm_phone(p_phone) = norm_phone(t.phone))
         or (nullif(btrim(coalesce(p_email, '')), '') is not null and lower(btrim(p_email)) = lower(btrim(coalesce(t.email, '')))) then
        v_id := t.id;
      else
        v_tok_other := t.id;
        v_note := '※専用リンクから、登録と違う氏名・連絡先で回答がありました（元の応募者: ' || t.name || 'さん）。本人なら応募者の画面で「まとめる」を押してください。';
      end if;
    end if;
  end if;
  if v_id is null then
    v_id := applicant_match(p_name, p_phone, p_email);
    if v_id is not distinct from v_tok_other then v_id := null; end if;
  end if;
  if v_id is not null then
    v_dup := true;
    update applicants set
      answers  = answers || v_ans,
      form_key = coalesce(form_key, p_form_key),
      phone    = coalesce(nullif(btrim(coalesce(phone,'')),''), nullif(btrim(coalesce(p_phone,'')),'')),
      email    = coalesce(nullif(btrim(coalesce(email,'')),''), nullif(btrim(coalesce(p_email,'')),'')),
      interview_prefs = coalesce(v_prefs, interview_prefs),
      form_received_at = now(),
      form_seen_at = null,
      updated_at = now()
     where id = v_id;
  else
    v_id := gen_random_uuid();
    insert into applicants (id, form_key, name, phone, email, source, answers, interview_prefs, form_received_at)
    values (v_id, p_form_key, trim(p_name),
            nullif(trim(coalesce(p_phone,'')),''), nullif(trim(coalesce(p_email,'')),''),
            'form', v_ans, v_prefs, now());
  end if;

  -- 採用担当へ通知（Lark・Chatworkにもこの本文がそのまま飛ぶ）
  insert into notifications (recipient_id, type, body_i18n, link)
  select u.id, 'applicant_new',
         jsonb_build_object('ja',
           case when v_dup then 'すでに登録がある方から応募がありました: '
                           else '新しい応募がありました: ' end
           || trim(p_name) || 'さん（' || f.title || '）'
           || case when v_ptxt is not null then E'\n面接の希望日時: ' || v_ptxt else '' end
           || case when coalesce(btrim(p_phone),'') <> '' then E'\n電話: ' || btrim(p_phone) else '' end
           || case when v_note is not null then E'\n' || v_note else '' end),
         jsonb_build_object('applicant_id', v_id)
    from users u where u.is_active and has_feature(u.id, 'recruit');
  return v_id;
end $function$;
grant execute on function public.apply_submit(text, text, text, text, jsonb, text) to anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_prefill(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_a applicants%rowtype;
begin
  if length(coalesce(p_token, '')) <> 64 then return jsonb_build_object('ok', false); end if;
  select a.* into v_a from applicant_form_tokens t join applicants a on a.id = t.applicant_id
   where t.token = p_token and a.hired_at is null and a.exited_at is null;
  if v_a.id is null then return jsonb_build_object('ok', false); end if;
  -- 2026-11-30: 氏名は返さない（違う人にリンクが届いても名前が見えない）
  return jsonb_build_object('ok', true, 'linked', v_a.line_user_id is not null);
end $function$;

notify pgrst, 'reload schema';

commit;
