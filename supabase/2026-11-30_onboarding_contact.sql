-- =============================================================
-- 2026-11-30 本人への連絡と返信・交通費の自動承認の直し（担当D・社長承認）
--   ① 返信の行き先を決める関数 onboarding_reply_target（連絡を送ってから 14 日以内の人の入社手続き）
--   ② 交通費の自動承認が記録できなかった不具合（操作者なしを受け付けなかった）: サーバーからの承認だけ、操作者なしを許す
--   ③ 扶養・年末調整のお願いの名乗りを、入社する店舗名に
--   ④ 本人への連絡をオン（app_settings.onboarding_alerts.person_notify_enabled）
--   戻し方: 2026-11-30_onboarding_contact_rollback.sql（先にこれ、次に EF を前の版へ）
--   ※ EF onboarding-notify・line-webhook・slack-events・slack-interact を先に反映してから適用する
-- =============================================================
begin;

create or replace function public.onboarding_reply_target(p_user uuid default null, p_line text default null)
 returns uuid language sql stable security definer set search_path to 'public'
as $function$
  select w.id from onboarding_workflows w
   where w.status <> 'cancelled'
     and (w.user_id = p_user
       or (coalesce(p_line, '') <> '' and w.user_id in (select u.id from users u where u.line_user_id = p_line
                                                        union select a.user_id from applicants a where a.line_user_id = p_line and a.user_id is not null)))
     and exists (select 1 from onboarding_events e where e.workflow_id = w.id and e.kind = 'person.contact'
                  and e.payload ->> 'sent' = 'true' and e.created_at > now() - interval '14 days')
   order by w.created_at desc limit 1
$function$;
revoke all on function public.onboarding_reply_target(uuid, text) from public, anon, authenticated;
grant execute on function public.onboarding_reply_target(uuid, text) to service_role;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.onboarding_commute_decide(uuid,text,integer,text,uuid)'::regprocedure);
  if position('/*contact-1130*/' in d) > 0 then return; end if;
  v_old := $o$v_actor := public.onboarding_resolve_actor(p_actor);$o$;
  v_new := $n$/*contact-1130*/ v_actor := case when auth.uid() is null and p_actor is null and p_decision = 'approved' and public.onboarding_is_service() then null else public.onboarding_resolve_actor(p_actor) end;$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_commute_decide (1)'; end if;
  d := replace(d, v_old, v_new);
  v_old := $o$v_via := case when auth.uid() is null then 'slack' else 'nippo' end;$o$;
  v_new := $n$v_via := case when auth.uid() is null and p_actor is null then 'auto' when auth.uid() is null then 'slack' else 'nippo' end;$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.onboarding_commute_decide (2)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

do $do$
declare d text; v_old text; v_new text;
begin
  d := pg_get_functiondef('public.post_join_remind_text(text,jsonb)'::regprocedure);
  if position('/*contact-1130*/' in d) > 0 then return; end if;
  v_old := $o$'さん、お疲れさまです。N-Style 本部です。'$o$;
  v_new := $n$'さん、お疲れさまです。' /*contact-1130*/ || coalesce((select replace(replace(s.name, ' ', ''), '　', '') from users u join user_stores us on us.user_id = u.id join stores s on s.id = us.store_id where u.name = p_name and u.is_active order by us.is_primary desc, s.sort_order limit 1), '本部') || 'です。'$n$;
  if position(v_old in d) = 0 then raise exception '書き換える場所が見つかりません: public.post_join_remind_text (1)'; end if;
  d := replace(d, v_old, v_new);
  execute d;
end $do$;

update app_settings set value = value || jsonb_build_object('person_notify_enabled', true), updated_at = now() where key = 'onboarding_alerts';

commit;
