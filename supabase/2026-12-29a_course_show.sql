-- コースを、お客様に出す・下げる（1コースずつ）。仕事の種類 show。流し直してよい。戻しは 2026-12-29a_course_show_rollback.sql
--   changes = { on: true/false }、expected = { snapshot: 出したときに「入れた内容」として記録する、媒体の今の値 }
begin;
do $$
declare v text; f text; x text[];
begin
  alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_kind_check;
  alter table public.crs_push_jobs add constraint crs_push_jobs_kind_check check (kind in ('read','update','discover','sort','photo','shop_read','shop_update','shop_coupon','show'));
  alter table public.crs_push_jobs drop constraint if exists crs_push_jobs_show_ck;
  alter table public.crs_push_jobs add constraint crs_push_jobs_show_ck check (kind <> 'show' or (account_id is not null and course_id is not null and media_course_id is not null and coalesce(jsonb_typeof(changes->'on'), '') = 'boolean' and coalesce(jsonb_typeof(expected), '') = 'object'));
  -- 今の関数の、この文字の所だけを変える（ほかの所はそのまま）
  foreach x slice 1 in array array[
    ['crs_push_claim', 'kind in (''update'',''sort'',''photo'',''shop_update'',''shop_coupon'')', 'kind in (''update'',''sort'',''photo'',''show'',''shop_update'',''shop_coupon'')'],
    ['crs_push_finish', 'if j.kind = ''sort'' and p_ok and jsonb_typeof(p_result->''order'') = ''array'' then', 'if j.kind in (''sort'',''show'') and p_ok and jsonb_typeof(p_result->''order'') = ''array'' then']] loop
    f := pg_get_functiondef((select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = x[1]));
    if position(x[3] in f) > 0 then continue; end if;
    v := replace(f, x[2], x[3]);
    if v = f then raise exception '% の中に、変える所が見つかりません', x[1]; end if;
    execute v;
  end loop;
end $$;
create unique index if not exists crs_push_jobs_one_show_ix on public.crs_push_jobs (account_id, media_course_id) where kind = 'show' and status in ('queued','running');

-- 終わったら、台帳の「出す・出さない」と、日にちの予約（並べ替え）を、媒体に合わせる
create or replace function public.crs_show_done() returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $function$
declare a public.crs_media_accounts; v_on boolean := (new.changes->>'on')::boolean; v_fam uuid[]; s public.crs_scheduled_changes; cc jsonb; ee jsonb;
begin
  if (new.result->>'listed')::boolean is distinct from v_on then return new; end if; -- 頼んだとおりになっていない
  select * into a from crs_media_accounts where id = new.account_id;
  select array_agg(k.id) into v_fam from crs_courses c join crs_courses k on k.id = c.id or k.family_id = c.family_id where c.id = new.course_id;
  if v_on then
    insert into crs_media_listings (course_id, media, media_course_id, overrides) select k, a.media, new.media_course_id, '{}'::jsonb from unnest(v_fam) k
      where not exists (select 1 from crs_media_listings l where l.course_id = k and l.media = a.media);
    update crs_media_listings set enabled = true, removed_at = null, published_snapshot = coalesce(new.expected->'snapshot', published_snapshot), published_at = now(), published_by = new.created_by where course_id = any(v_fam) and media = a.media;
  else
    update crs_media_listings set enabled = false, removed_at = now() where course_id = any(v_fam) and media = a.media;
  end if;
  insert into crs_publish_log (course_id, media, kind, snapshot, by_user) values (new.course_id, a.media, case when v_on then 'published' else 'removed' end, case when v_on then new.expected->'snapshot' end, new.created_by);
  -- 「その日に、この順で並べる」予定: 見ているはずの順と、並べる順の両方から外す（足す）。違うままだと、その日に止まる
  for s in select * from crs_scheduled_changes where account_id = a.id and kind = 'sort' and queued_at is null for update loop
    select jsonb_build_object('order', coalesce(jsonb_agg(v order by n) filter (where v <> new.media_course_id), '[]'::jsonb)) into cc from jsonb_array_elements_text(s.changes->'order') with ordinality t(v, n);
    select jsonb_build_object('order', coalesce(jsonb_agg(v order by n) filter (where v <> new.media_course_id), '[]'::jsonb)) into ee from jsonb_array_elements_text(s.expected->'order') with ordinality t(v, n);
    if v_on then
      ee := jsonb_build_object('order', (ee->'order') || to_jsonb(new.media_course_id));
      if s.changes->'order' ? new.media_course_id then cc := jsonb_build_object('order', s.changes->'order'); else cc := jsonb_build_object('order', (cc->'order') || to_jsonb(new.media_course_id)); end if;
    end if;
    if cc->'order' <> '[]'::jsonb and ee->'order' <> '[]'::jsonb then update crs_scheduled_changes set changes = s.changes || cc, expected = s.expected || ee where id = s.id; end if;
  end loop;
  return new;
end $function$;
revoke all on function public.crs_show_done() from public, anon, authenticated;
drop trigger if exists crs_show_done on public.crs_push_jobs;
create trigger crs_show_done after update of status on public.crs_push_jobs for each row when (new.kind = 'show' and new.status = 'done' and old.status is distinct from 'done') execute function public.crs_show_done();
commit;
