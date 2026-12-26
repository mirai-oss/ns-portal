-- ホットペッパー: 社内情報管理に登録済みのお店のログインを、コース管理で使う印にする（社長の了解 2026-12-26・1月分を入れるため）
--   ログインを押すのは人（お店のパソコンの「ホットペッパー_ログイン」）。お店の決まっていない登録（本社・N-Style の1件ずつ）は入れない。2回流しても増えない
insert into crs_media_logins (corporation_id, media, label, source, info_credential_id, id_hint)
select co.id, 'hotpepper', coalesce((select left(string_agg(s.name, '・' order by s.name), 60) from info.credential_stores cs join info.stores s on s.id = cs.store_id where cs.credential_id = c.id), ''), 'info', c.id, left(btrim(c.username), 2) || '…'
  from info.credentials c join corporations co on co.legacy_info_id = c.corporation_id
 where c.category = '広告媒体' and crs_info_media(c.service_name, c.login_url) = 'hotpepper' and c.status is distinct from '解約済'
   and btrim(coalesce(c.username, '')) <> '' and exists (select 1 from info.credential_secrets x where x.credential_id = c.id and x.secret <> '')
   and exists (select 1 from info.credential_stores cs join info.stores i on i.id = cs.store_id join stores s on s.id = i.hub_store_id where cs.credential_id = c.id and s.is_active and s.location_type = 'store' and not coalesce(s.seisan_target, false))
   and not exists (select 1 from crs_media_logins l where l.info_credential_id = c.id);
