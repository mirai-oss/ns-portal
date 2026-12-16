-- 閉じた18件を、閉じる前の値に戻す（控えの表の値で上書き）。控えの表は残す。
begin;
update public.kd_unresolved_names u
   set status = c.status, resolved_at = c.resolved_at, resolved_by = c.resolved_by
  from public.kd_unresolved_names_closed_20261217 c
 where c.id = u.id;
commit;
