-- 24番 ③の戻し: 黒霧屋 新横浜の stores.corporation_id を LiveGate → トーホー に戻す（切替前の値）
begin;
do $$
declare n int;
begin
  update public.stores set corporation_id = '9f3f5239-d346-42b9-86cf-144e246cebeb'
   where id = '1cbb4844-8583-494d-bbbc-d4f68a4a13fb' and corporation_id = 'd5d1c4ac-660c-43cf-9f9b-36b7cdfcc32b';
  get diagnostics n = row_count;
  if n <> 1 then raise exception '想定と違います（今の法人が LiveGate ではありません）。中止します'; end if;
end $$;
commit;
