-- 媒体の仕事を取る順番: 直す仕事を先、読み取りは後（2026-12-28）。変えたのは order by だけ
CREATE OR REPLACE FUNCTION public.crs_push_claim(p_worker text, p_write boolean, p_write_media text[] DEFAULT NULL::text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  j public.crs_push_jobs;
  a public.crs_media_accounts;
  l public.crs_media_logins;
  v_id uuid;
begin
  -- 同時に2台が取りに来ても、同じログインの仕事を2つ渡さないように、1台ずつ順に取る
  perform pg_advisory_xact_lock(hashtextextended('crs_push_claim', 0));
  update crs_push_jobs set status = 'failed', error_kind = 'unknown', error = '媒体の画面で、入ったかどうかを確かめてください', finished_at = now()
   where kind in ('update','sort','photo','shop_update') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';
  update crs_push_jobs set
      status = case when attempts < 3 then 'queued' else 'failed' end,
      error_kind = case when attempts < 3 then null else 'timeout' end,
      error = case when attempts < 3 then null else '読み取りが途中で止まりました' end,
      finished_at = case when attempts < 3 then null else now() end
   where kind in ('read','discover','shop_read') and status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - interval '20 minutes';

  loop
    select q.id into v_id from crs_push_jobs q
      left join crs_media_accounts x on x.id = q.account_id
      left join crs_media_logins y on y.id = case when q.kind = 'discover' then q.login_id else x.login_id end
     where q.status = 'queued'
       -- 同じログインの仕事を、同時に2つ実行しない
       and not exists (select 1 from crs_push_jobs r where r.status = 'running' and r.login_id is not distinct from y.id)
       and case
       -- 店舗情報: 受け取れる印（shop）を出した相手にだけ渡す。直す仕事は、その媒体の印（shop:tabelog など）があるときだけ
       when q.kind in ('shop_read','shop_update') then
         'shop' = any(coalesce(p_write_media, '{}')) and not ('hotpepper_window' = any(p_write_media))
         and (x.media <> 'hotpepper' or ('hotpepper:' || x.ext_id) = any(p_write_media))
         and (q.kind = 'shop_read' or ('shop:' || x.media) = any(p_write_media))
       when p_write_media is null then
         q.kind in ('read','update') and x.media = 'tabelog' and coalesce(y.source, 'env') = 'env' and (q.kind = 'read' or coalesce(p_write, false))
       else
         case when coalesce(x.media, y.media) = 'hotpepper' then
           -- ホットペッパー: ログインは、人が押す窓（hotpepper_window）だけが取る。読み書きは、人のログインが生きているお店の分だけ
           case when q.kind = 'discover' then 'hotpepper_window' = any(p_write_media)
                else ('hotpepper:' || x.ext_id) = any(p_write_media) and (q.kind = 'read' or 'hotpepper' = any(p_write_media)) end
         else not ('hotpepper_window' = any(p_write_media)) and ( -- update・sort・photo は、その媒体に書いてよいときだけ
           q.kind in ('read','discover')
           or (x.media = 'tabelog' and coalesce(p_write, false))
           or (x.media in ('gnavi', 'retty') and x.media = any(p_write_media)))
         end
       end
     -- 人が押した仕事（直す・ログインを確かめる）が先。毎朝の読み取り（全店で 40 件ほど）の後ろに並ばせない
     order by (q.kind in ('read','shop_read')), q.created_at for update of q skip locked limit 1;
    if v_id is null then return jsonb_build_object('job', null); end if;
    select * into j from crs_push_jobs where id = v_id;
    a := null; l := null;
    if j.kind <> 'discover' then
      select * into a from crs_media_accounts where id = j.account_id;
      if not coalesce(a.is_active, false) then
        update crs_push_jobs set status = 'failed', error_kind = 'other', error = 'このアカウントは使っていません', finished_at = now() where id = j.id;
        continue;
      end if;
      j.login_id := a.login_id;
    end if;
    if j.login_id is not null then
      select * into l from crs_media_logins where id = j.login_id;
      if l.status = 'failed' or not coalesce(l.is_active, false) then
        update crs_push_jobs set status = 'failed', error_kind = 'auth_expired', error = 'ID かパスワードを確かめてください', finished_at = now() where id = j.id;
        continue;
      end if;
    end if;
    update crs_push_jobs set status = 'running', login_id = j.login_id, attempts = attempts + 1, started_at = now(), heartbeat_at = now(),
        result = jsonb_build_object('worker', left(coalesce(p_worker, ''), 100))
     where id = j.id returning * into j;
    return jsonb_build_object('job', to_jsonb(j) || jsonb_build_object('ext_id', a.ext_id, 'media', coalesce(a.media, l.media), 'login_id', j.login_id));
  end loop;
end $function$;
