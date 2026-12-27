-- 2026-12-27 予約帳の取り込み（食べログノート・ダイニー予約台帳）も、社内情報管理の ID・パスワードで入る（社長の指示）
--  お店のパソコンの取り込みだけが呼ぶ。呼ぶたびに今の登録を読むので、社内情報管理で直せば次の取り込みから新しい物になる。
--  食べログ: コース・店舗情報と同じ、お店ごとのログイン（crs_media_accounts → crs_media_logins）。入れないと分かっている物は渡さない
--  ダイニー: 解約していない「ダイニー」の登録のうち、名前に「うお蔵」「黒霧屋」が入っているか、そのお店に結んである物（新しい順に2つまで）
create or replace function public.rsv_login_secret(p_source text, p_ext text default null, p_store uuid default null) returns jsonb
language plpgsql stable security definer set search_path to 'public', 'pg_temp' as $$
declare v jsonb;
begin
  if p_source = 'tabelog_note' then
    select jsonb_agg(jsonb_build_object('login', btrim(k.username), 'password', x.secret)) into v
      from crs_media_accounts a
      join crs_media_logins l on l.id = a.login_id and l.is_active and l.source = 'info' and l.status is distinct from 'failed'
      join info.credentials k on k.id = l.info_credential_id and k.status is distinct from '解約済'
      join info.credential_secrets x on x.credential_id = k.id
     where a.media = 'tabelog' and a.is_active and a.ext_id = p_ext
       and coalesce(btrim(k.username), '') <> '' and coalesce(x.secret, '') <> '';
  elsif p_source = 'dinii' then
    select jsonb_agg(jsonb_build_object('login', q.login, 'password', q.secret) order by q.t desc) into v from (
      select btrim(k.username) as login, x.secret, coalesce(k.updated_at, k.created_at) as t
        from info.credentials k join info.credential_secrets x on x.credential_id = k.id
       where k.status is distinct from '解約済' and k.service_name ~* 'ダイニー|dinii'
         and coalesce(btrim(k.username), '') <> '' and coalesce(x.secret, '') <> ''
         and (k.service_name ~ 'うお蔵|黒霧屋'
              or exists (select 1 from info.credential_stores cs join info.stores i on i.id = cs.store_id where cs.credential_id = k.id and i.hub_store_id = p_store))
       order by t desc limit 2) q;
  else
    raise exception '知らない取り込みです';
  end if;
  return coalesce(v, '[]'::jsonb);
end $$;
revoke all on function public.rsv_login_secret(text, text, uuid) from public, anon, authenticated;
grant execute on function public.rsv_login_secret(text, text, uuid) to service_role;
