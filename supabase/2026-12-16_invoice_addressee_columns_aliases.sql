-- 請求書の宛名で会社を決める仕組み 第1段階（足すだけ）案・担当C・2026-12-16（社長OKのあとに本番）
-- ① invoices に3列を足す（既存の行は null/false のまま・既存の動きは変わらない）
-- ② corporation_aliases に会社の別名を足す（取込側の完全一致で使われる。下の「影響」参照）
begin;
alter table public.invoices
  add column if not exists addressee_company text,
  add column if not exists corp_source text,
  add column if not exists corp_needs_review boolean not null default false;
comment on column public.invoices.addressee_company is '宛名の文字（AI読み取りの結果をコピー）。会社を決めた根拠の表示用';
comment on column public.invoices.corp_source is '会社を決めた根拠: addressee / store / vendor_default / login / manual / none';
comment on column public.invoices.corp_needs_review is '宛名と今の会社が食い違う等、人の確認が要るとき true';

insert into public.corporation_aliases (corporation_id, alias, source, is_active)
select c.id, v.alias, 'invoice-addressee-2026-12-16', true
from (values
  ('N-Style','Ｎスタイル'),
  ('トーホー','トウホウエージェンシー'),
  ('トーホー','ト-ホ-エ-ジエンシ-')
) v(cname, alias)
join public.corporations c on c.name = v.cname
where not exists (select 1 from public.corporation_aliases a where a.corporation_id=c.id and a.alias=v.alias);

do $$ begin
  if (select count(*) from information_schema.columns where table_name='invoices' and column_name in ('addressee_company','corp_source','corp_needs_review'))<>3 then raise exception '列が3つ入っていません'; end if;
  if (select count(*) from public.corporation_aliases where source='invoice-addressee-2026-12-16')<>3 then raise exception '別名が3件入っていません'; end if;
end $$;
commit;
select (select count(*) from public.corporation_aliases where source='invoice-addressee-2026-12-16') n_alias,
       (select count(*) from information_schema.columns where table_name='invoices' and column_name in ('addressee_company','corp_source','corp_needs_review')) n_cols;
