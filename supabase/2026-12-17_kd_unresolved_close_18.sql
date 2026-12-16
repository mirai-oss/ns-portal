-- kd_unresolved_names の未解決（open）のうち「閉じてよい18件」を閉じる（2026-12-17 担当D・下書き・未適用。適用は社長OKのあと）
--   A) 15件: ダイニー支払い／広告／PL の古い記録。いまは別名表・店舗名で名前が通る（解消済み）ものだけ。
--   B) 3件: インフォマート仕入れの「✅ ダッシュボード転記完了…」。店名ではなく取込の応答文を読み違えた誤記録。
--   閉じる前の値は、控えの表（kd_unresolved_names_closed_20261217）に残す。戻しは _ROLLBACK で、控えの値に戻す。
--   店舗名の実名は、このファイルには書かない（条件だけ）。
begin;

create table if not exists public.kd_unresolved_names_closed_20261217 as
  select u.*, now() as closed_at, case when u.source_table = 'infomart-siire' then 'B' else 'A' end as grp
    from public.kd_unresolved_names u
   where false;
alter table public.kd_unresolved_names_closed_20261217 enable row level security;
revoke all on public.kd_unresolved_names_closed_20261217 from public, anon, authenticated;
grant all on public.kd_unresolved_names_closed_20261217 to service_role;
comment on table public.kd_unresolved_names_closed_20261217 is '2026-12-17 に閉じた未解決の店舗名の、閉じる前の記録（戻し用）。サーバーのみ。';

-- 控えを先に取る（まだ控えにない行だけ）
insert into public.kd_unresolved_names_closed_20261217
select u.*, now(), case when u.source_table = 'infomart-siire' then 'B' else 'A' end
  from public.kd_unresolved_names u
 where u.status = 'open'
   and not exists (select 1 from public.kd_unresolved_names_closed_20261217 c where c.id = u.id)
   and (
     -- A: いまの別名表・店舗名で通る（括弧・空白をそろえて比べる）
     (u.source_table in ('dinii-payment-ns', 'kd_ad_monthly', 'kd_pl_monthly_summary') and (
        exists (select 1 from public.store_aliases a
                 where regexp_replace(btrim(regexp_replace(regexp_replace(a.alias, '[（(]', ' ', 'g'), '[）)]', ' ', 'g')), '[\s　]+', ' ', 'g')
                     = regexp_replace(btrim(regexp_replace(regexp_replace(u.raw_name, '[（(]', ' ', 'g'), '[）)]', ' ', 'g')), '[\s　]+', ' ', 'g'))
        or exists (select 1 from public.stores s
                    where regexp_replace(s.name, '[\s　]+', ' ', 'g')
                        = regexp_replace(btrim(regexp_replace(regexp_replace(u.raw_name, '[（(]', ' ', 'g'), '[）)]', ' ', 'g')), '[\s　]+', ' ', 'g'))))
     -- B: 取込の応答文を店名と読み違えた記録
     or (u.source_table = 'infomart-siire' and u.raw_name like '✅ ダッシュボード転記完了%')
   );

-- 控えにある行だけ閉じる（ほかの行・あとから増えた行には触らない）
update public.kd_unresolved_names u
   set status = 'resolved', resolved_at = coalesce(u.resolved_at, now())
  from public.kd_unresolved_names_closed_20261217 c
 where c.id = u.id and u.status = 'open';

commit;
