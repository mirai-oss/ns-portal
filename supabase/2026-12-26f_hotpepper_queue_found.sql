-- ホットペッパーのログインの窓: ログイン済みのお店は、コース管理につなぐ前でも開かない（2026-12-26）
CREATE OR REPLACE FUNCTION public.crs_hotpepper_queue(p_live text[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare n integer; v_wait boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  -- 前に窓を閉じて残った、自動で作った分は取り消す
  update crs_push_jobs j set status = 'cancelled', finished_at = now()
    from crs_media_logins l where l.id = j.login_id and l.media = 'hotpepper' and j.kind = 'discover' and j.status = 'queued' and j.created_by is null;
  select exists (select 1 from crs_push_jobs j join crs_media_accounts a on a.id = j.account_id
                  where a.media = 'hotpepper' and j.status = 'queued' and not (a.ext_id = any(coalesce(p_live, '{}')))) into v_wait;
  insert into crs_push_jobs (login_id, kind, status)
  select l.id, 'discover', 'queued' from crs_media_logins l
   where l.media = 'hotpepper' and l.is_active and l.status <> 'failed'
     and not exists (select 1 from crs_push_jobs j where j.login_id = l.id and j.kind = 'discover' and j.status in ('queued','running'))
     and case when v_wait then exists (select 1 from crs_push_jobs j join crs_media_accounts a on a.id = j.account_id
                                        where a.login_id = l.id and j.status = 'queued' and not (a.ext_id = any(coalesce(p_live, '{}'))))
              else not exists (select 1 from crs_media_accounts a where a.login_id = l.id and a.is_active and a.ext_id = any(coalesce(p_live, '{}')))
                   -- コース管理につなぐ前でも、ログインの確かめが済んでいて、まだ有効なお店は開かない（登録を直したら status が new に戻るので、また開く）
                   and not (l.status = 'ok' and exists (select 1 from crs_media_found f where f.login_id = l.id and f.ext_id = any(coalesce(p_live, '{}')))) end
   order by l.label;
  get diagnostics n = row_count;
  return n;
end $function$;
