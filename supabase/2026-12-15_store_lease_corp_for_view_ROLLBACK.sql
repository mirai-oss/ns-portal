-- 24番: store_lease_corp_for_view を取り除く（呼び出し元がなくなってから）
drop function if exists public.store_lease_corp_for_view(uuid, date);
