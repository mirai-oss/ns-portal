-- 鳥一代 本店の誤字2つを直す（社長の了解 2026-12-26）
--   食べログ 本店限定コース「わさ」→「鳥わさ」／ぐるなび 極コース「低音ロースト」→「低温ロースト」。台帳（12月・1月の両方の言い換え）と、媒体に入れる仕事2件
-- 流し直し禁止
begin;
do $do$
declare n int;
begin
  update crs_media_listings set overrides = jsonb_set(overrides, '{content}', to_jsonb(replace(overrides->>'content', '（わさ、', '（鳥わさ、')))
   where media = 'tabelog' and media_course_id = '303045920' and overrides->>'content' like '%（わさ、%';
  get diagnostics n = row_count; if n <> 2 then raise exception '食べログの台帳 %', n; end if;
  update crs_media_listings l set overrides = jsonb_set(overrides, '{COURSE_ALL_EAT_CONTENT}', to_jsonb(replace(overrides->>'COURSE_ALL_EAT_CONTENT', '低音ロースト', '低温ロースト')))
    from crs_courses k where k.id = l.course_id and k.store_id = 'bee9f74a-2079-4cf1-87d6-eb758e193d33'
     and l.media = 'gnavi' and l.media_course_id = '1' and l.overrides->>'COURSE_ALL_EAT_CONTENT' like '%低音ロースト%';
  get diagnostics n = row_count; if n <> 2 then raise exception 'ぐるなびの台帳 %', n; end if;
  insert into crs_push_jobs (account_id, kind, course_id, media_course_id, changes, expected, status)
  select a.id, 'update', k.id, m.media_course_id, jsonb_build_object(x.key, replace(m.fields->>x.key, x.old, x.new)), jsonb_build_object(x.key, m.fields->>x.key), 'queued'
    from (values ('tabelog', '13041811', '303045920', 'content', '（わさ、', '（鳥わさ、'), ('gnavi', 'ga0r309', '1', 'COURSE_ALL_EAT_CONTENT', '低音ロースト', '低温ロースト')) x(media, ext, no, key, old, new)
    join crs_media_accounts a on a.media = x.media and a.ext_id = x.ext and a.is_active
    join crs_media_current m on m.account_id = a.id and m.media_course_id = x.no and m.fields->>x.key like '%' || x.old || '%'
    join crs_media_listings l on l.media = x.media and l.media_course_id = x.no
    join crs_courses k on k.id = l.course_id and k.store_id = a.store_id and k.brand_id is not distinct from a.brand_id and k.apply_to = '2026-12-31';
  get diagnostics n = row_count; if n <> 2 then raise exception '仕事 %', n; end if;
end $do$;
commit;
