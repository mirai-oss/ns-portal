-- 2026-12-25 媒体の ID・パスワードを社内情報管理に入れたら、自動でログインを確かめて、お店につなぐ（社長の依頼）
--   1) まだ使っていない登録（食べログ・ぐるなび・Retty）を、コース管理で使う印にして、お店のパソコンにログインの確かめを頼む。1つの登録につき1回だけ
--      （ID・パスワードが違えば、今までどおりそこで止まる。何度も試さない）
--   2) 見つかったお店の名前に、看板の名前と場所の言葉が入っていて、相手が1つに決まるときだけつなぎ、コースを読む。決まらない物は、画面で人が選ぶ
--   3) 登録が入った媒体の「載せていない」の印（登録より前に付けた物）を外す
--   ホットペッパーは人のログインが要り、ヒトサラはまだ読めないので、3) だけ
--   対象は、自分たちで運営しているお店（営業中・お店・業務委託の精算書の対象ではない）
create table if not exists public.crs_auto_seen (credential_id uuid primary key, seen_at timestamptz not null default now());
alter table public.crs_auto_seen enable row level security;
revoke all on public.crs_auto_seen from public, anon, authenticated;
grant select, insert, update, delete on public.crs_auto_seen to service_role;
insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
values ('crs_auto_seen', 'corp', 'none', 'excluded', 'コース管理。自動でつなぐ仕組みが、もう試した登録の番号だけを覚える。service_role だけ')
on conflict (table_name) do nothing;

create or replace function public.crs_auto_connect() returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare k record; f record; v_login uuid; v_acc uuid; n_login int := 0; n_link int := 0; n_mark int := 0;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('crs_auto_connect', 0)) then return null; end if;

  -- 1) 登録 → 使う印と、ログインの確かめ
  for k in
    select c.id, m.media, co.id corp, left(btrim(c.username), 2) || '…' hint,
           coalesce((select left(string_agg(s.name, '・' order by s.name), 60) from info.credential_stores cs join info.stores s on s.id = cs.store_id where cs.credential_id = c.id), '') label
      from info.credentials c
      cross join lateral (select crs_info_media(c.service_name, c.login_url) media) m
      join corporations co on co.legacy_info_id = c.corporation_id
     where c.category = '広告媒体' and m.media in ('tabelog','gnavi','retty') and c.status is distinct from '解約済'
       and coalesce(c.updated_at, c.created_at) < now() - interval '1 minute' -- お店の結びを入れ終わるのを待つ
       and btrim(coalesce(c.username, '')) <> '' and exists (select 1 from info.credential_secrets x where x.credential_id = c.id and x.secret <> '')
       and not exists (select 1 from crs_media_logins l where l.info_credential_id = c.id)
       and not exists (select 1 from crs_auto_seen z where z.credential_id = c.id)
       -- 登録のお店の中に、まだつないでいない看板が1つでもあるときだけ
       and exists (select 1 from info.credential_stores cs join info.stores i on i.id = cs.store_id join stores s on s.id = i.hub_store_id
                    left join shukyaku_brands b on b.store_id = s.id and b.is_active is not false
                    where cs.credential_id = c.id and s.is_active and s.location_type = 'store' and not coalesce(s.seisan_target, false)
                      and not exists (select 1 from crs_media_accounts a where a.store_id = s.id and a.brand_id is not distinct from b.id and a.media = m.media and a.is_active))
     order by c.created_at limit 5
  loop
    insert into crs_media_logins (corporation_id, media, label, source, info_credential_id, id_hint) values (k.corp, k.media, k.label, 'info', k.id, k.hint) returning id into v_login;
    insert into crs_push_jobs (login_id, kind, status) values (v_login, 'discover', 'queued');
    insert into crs_auto_seen (credential_id) values (k.id) on conflict do nothing;
    insert into gbp_audit (action, detail) values ('crs_auto_login', jsonb_build_object('login_id', v_login, 'credential_id', k.id));
    n_login := n_login + 1;
  end loop;

  -- 1b) 社内情報管理で ID かパスワードを直した登録（印が new に戻っている）は、もう一度だけ確かめる
  insert into crs_push_jobs (login_id, kind, status)
  select l.id, 'discover', 'queued' from crs_media_logins l
   where l.is_active and l.source = 'info' and l.status = 'new' and l.media in ('tabelog','gnavi','retty') and l.updated_at < now() - interval '1 minute'
     and not exists (select 1 from crs_push_jobs j where j.login_id = l.id and j.kind = 'discover' and (j.status in ('queued','running') or j.created_at >= l.updated_at))
  on conflict do nothing;

  -- 2) 見つかったお店 → つなぐ（前に人が外した番号は、触らない）
  for f in
    with shop as (
      select l.id login_id, l.media, l.info_credential_id cred, x.ext_id, x.name,
             regexp_replace(lower(normalize(x.name, NFKC)), '\s', '', 'g') n,
             (select array_agg(i.hub_store_id) from info.credential_stores cs join info.stores i on i.id = cs.store_id where cs.credential_id = l.info_credential_id and i.hub_store_id is not null) ties
        from crs_media_found x join crs_media_logins l on l.id = x.login_id
       where l.is_active and l.status = 'ok' and l.source = 'info' and l.media in ('tabelog','gnavi','retty') and x.name !~ '閉店'
         and not exists (select 1 from crs_media_accounts a where a.media = l.media and a.ext_id = x.ext_id)
    ), unit as (
      select s.id store_id, b.id brand_id, regexp_replace(lower(normalize(coalesce(b.name, s.name), NFKC)), '\s', '', 'g') brand,
             -- 場所の言葉 = お店の名前のうち、看板の名前ではない言葉（鳥一代 新橋 → 新橋）
             (select array_agg(w) from (select case when length(t) > 2 then regexp_replace(lower(t), '店$', '') else lower(t) end w from regexp_split_to_table(normalize(s.name, NFKC), '\s+') t) q
               where length(w) >= 2 and not exists (select 1 from shukyaku_brands o where o.store_id = s.id and regexp_replace(lower(normalize(o.name, NFKC)), '\s', '', 'g') = w)) places
        from stores s left join shukyaku_brands b on b.store_id = s.id and b.is_active is not false
       where s.is_active and s.location_type = 'store' and not coalesce(s.seisan_target, false)
    ), hit as (
      select shop.*, u.store_id, u.brand_id, count(*) over (partition by shop.login_id, shop.ext_id) per_shop, count(*) over (partition by shop.media, u.store_id, u.brand_id) per_unit
        from shop join unit u on position(u.brand in shop.n) > 0
         and (u.places is null or exists (select 1 from unnest(u.places) p where position(p in shop.n) > 0))
         and u.store_id = any(shop.ties) -- 登録にお店が決まっているときだけ
         and not exists (select 1 from crs_media_accounts a where a.store_id = u.store_id and a.brand_id is not distinct from u.brand_id and a.media = shop.media and a.is_active)
    )
    select * from hit where per_shop = 1 and per_unit = 1
  loop
    insert into crs_media_accounts (store_id, brand_id, media, ext_id, label, login_id) values (f.store_id, f.brand_id, f.media, f.ext_id, f.name, f.login_id) returning id into v_acc;
    insert into crs_push_jobs (account_id, kind, status) values (v_acc, 'read', 'queued');
    insert into gbp_audit (action, detail) values ('crs_auto_link', jsonb_build_object('account_id', v_acc, 'login_id', f.login_id, 'store_id', f.store_id));
    n_link := n_link + 1;
  end loop;

  -- 3) 登録のあとも残っている「載せていない」を外す。登録の名前に看板があれば、その看板だけ
  delete from crs_media_unused u
   where not u.used and exists (
     select 1 from info.credentials c join info.credential_stores cs on cs.credential_id = c.id join info.stores i on i.id = cs.store_id
      where i.hub_store_id = u.store_id and c.category = '広告媒体' and c.status is distinct from '解約済' and crs_info_media(c.service_name, c.login_url) = u.media
        and coalesce(c.updated_at, c.created_at) > u.created_at and btrim(coalesce(c.username, '')) <> ''
        and (u.brand_id is null
             or exists (select 1 from shukyaku_brands b where b.id = u.brand_id and position(b.name in c.service_name) > 0)
             or not exists (select 1 from shukyaku_brands b where b.store_id = u.store_id and position(b.name in c.service_name) > 0)));
  get diagnostics n_mark = row_count;
  return jsonb_build_object('login', n_login, 'link', n_link, 'mark', n_mark);
end $$;
revoke all on function public.crs_auto_connect() from public, anon, authenticated;

select cron.schedule('crs-auto-connect', '*/5 * * * *', 'select public.crs_auto_connect()');
