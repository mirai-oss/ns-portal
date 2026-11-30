-- 2026-11-30_onboarding_contact.sql の戻し
begin;
update app_settings set value = value || jsonb_build_object('person_notify_enabled', false), updated_at = now() where key = 'onboarding_alerts';
drop function if exists public.onboarding_reply_target(uuid, text);

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.onboarding_commute_decide(uuid,text,integer,text,uuid)'::regprocedure);
  if position('/*contact-1130*/' in d) = 0 then return; end if;
  v_old := $o$/*contact-1130*/ v_actor := case when auth.uid() is null and p_actor is null and p_decision = 'approved' and public.onboarding_is_service() then null else public.onboarding_resolve_actor(p_actor) end;$o$;
  v_new := $n$v_actor := public.onboarding_resolve_actor(p_actor);$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_commute_decide (1)'; end if;
  d := replace(d, v_old, v_new);
  v_old := $o$v_via := case when auth.uid() is null and p_actor is null then 'auto' when auth.uid() is null then 'slack' else 'nippo' end;$o$;
  v_new := $n$v_via := case when auth.uid() is null then 'slack' else 'nippo' end;$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_commute_decide (2)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.post_join_remind_text(text,jsonb)'::regprocedure);
  if position('/*contact-1130*/' in d) = 0 then return; end if;
  v_old := $o$'さん、お疲れさまです。' /*contact-1130*/ || coalesce((select replace(replace(s.name, ' ', ''), '　', '') from users u join user_stores us on us.user_id = u.id join stores s on s.id = us.store_id where u.name = p_name and u.is_active order by us.is_primary desc, s.sort_order limit 1), '本部') || 'です。'$o$;
  v_new := $n$'さん、お疲れさまです。N-Style 本部です。'$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.post_join_remind_text (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

commit;
