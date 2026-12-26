delete from public.crs_scheduled_changes s using public.crs_media_accounts a
 where a.id = s.account_id and s.run_on = '2027-01-01' and s.queued_at is null and (a.media = 'retty' or (a.ext_id = 'ghrx702' and s.kind = 'sort'));
