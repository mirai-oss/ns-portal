-- 2026-12-24g_course_terms.sql の戻し（入れた記録・媒体の出し分けと言葉・時期の情報は消える。媒体に出した内容は変わらない）
-- 時期ごとに作った行は、別々のコースとして残る（消すかどうかは人が判断する）。コースの保存は第1段の形に戻る。
begin;
drop function if exists public.crs_terms_add(jsonb, uuid);
drop function if exists public.crs_term_cancel(uuid, uuid);
drop table if exists public.crs_publish_log;
delete from public.tenant_scope_registry where table_name = 'crs_publish_log';
drop trigger if exists crs_courses_family_tg on public.crs_courses;
drop function if exists public.crs_course_family();

-- コース本体と料理を1つの取引で保存する。version が違えば 'conflict' を返し、何も変えない
create or replace function public.crs_course_save(p jsonb, p_user uuid) returns text
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  r public.crs_courses := jsonb_populate_record(null::public.crs_courses, p - 'dishes');
  v_id uuid;
begin
  if r.id is null then
    insert into crs_courses (store_id, brand_id, name, headline, prefix, price_in, list_price_in, description, dishes_note, top_note,
      drink_plan_id, stay_minutes, min_people, max_people, caution, question, net_reservation, photo_url, status, starts_on, ends_on,
      match_word, sort_order, updated_by)
    values (r.store_id, r.brand_id, r.name, r.headline, r.prefix, r.price_in, r.list_price_in, r.description, r.dishes_note, r.top_note,
      r.drink_plan_id, r.stay_minutes, r.min_people, r.max_people, r.caution, r.question, r.net_reservation, r.photo_url, r.status, r.starts_on, r.ends_on,
      r.match_word, r.sort_order, p_user)
    returning id into v_id;
  else
    update crs_courses set brand_id = r.brand_id, name = r.name, headline = r.headline, prefix = r.prefix, price_in = r.price_in,
      list_price_in = r.list_price_in, description = r.description, dishes_note = r.dishes_note, top_note = r.top_note,
      drink_plan_id = r.drink_plan_id, stay_minutes = r.stay_minutes, min_people = r.min_people, max_people = r.max_people,
      caution = r.caution, question = r.question, net_reservation = r.net_reservation, photo_url = r.photo_url, status = r.status,
      starts_on = r.starts_on, ends_on = r.ends_on, match_word = r.match_word, sort_order = r.sort_order,
      version = version + 1, updated_by = p_user, updated_at = now()
    where id = r.id and version = r.version
    returning id into v_id;
    if v_id is null then return 'conflict'; end if;
    delete from crs_dishes where course_id = v_id;
  end if;
  insert into crs_dishes (course_id, seq, name, note, offset_minutes, station)
  select v_id, t.ord, t.d->>'name', coalesce(t.d->>'note', ''), (t.d->>'offset_minutes')::int, t.d->>'station'
    from jsonb_array_elements(coalesce(p->'dishes', '[]'::jsonb)) with ordinality as t(d, ord);
  return v_id::text;
end $$;
revoke all on function public.crs_course_save(jsonb, uuid) from public, anon, authenticated;
grant execute on function public.crs_course_save(jsonb, uuid) to service_role;

drop index if exists public.crs_courses_family_ix;
alter table public.crs_courses drop constraint if exists crs_courses_apply_ck;
alter table public.crs_courses drop column if exists family_id, drop column if exists apply_from, drop column if exists apply_to;
alter table public.crs_media_listings drop column if exists enabled, drop column if exists title_prefix,
  drop column if exists extra_text, drop column if exists removed_at;
commit;
