-- =============================================================
-- 役員日報の2つの表に「法人の印（corporation_id）」の列を足す（2026-12-16 担当B・社長OKのあとに実行）
--   対象: exec_report_threads（親投稿の記録） / exec_report_dm_targets（個人DMの登録）
--   設計書_法人ごとの分離_サブスク化_2026-12-14.md §12（社長決定A 12/15）。
-- 方針（動きは変えない・追加だけ）:
--   ・列は空欄を許す。空欄＝グループ共通（今までの「全グループで共有」のまま）。今ある行はすべて空欄のまま。
--   ・見える範囲は今のまま（行の方針は付けない・サービスの鍵だけが読み書き）。空欄を「誰にでも見える」扱いにしない。
--   ・この列は、会社を切り離すときのための印。実際に使い始めるときは、改めて社長の承認を取る（コードもまだ読み書きしない）。
-- 守り: 列の追加の前後で、2表の権限（relacl）・行の方針の数・行数・RLS が変わっていないことを確かめ、違えば
--       例外で止める（全体が元に戻る＝何も変わらない）。
-- 戻し方: 2026-12-16_exec_report_corporation_id_ROLLBACK.sql（列を消す）。
-- 実データ（氏名・ID）はこのSQLに書かない。
-- =============================================================
begin;

do $$
declare
  t text;
  v_before jsonb := '{}'::jsonb;
  v_after  jsonb := '{}'::jsonb;
  v_rows   bigint;
begin
  -- 0. 前提（表が無ければ何もせず止める）
  foreach t in array array['exec_report_threads', 'exec_report_dm_targets'] loop
    if to_regclass('public.' || t) is null then raise exception '表 % がありません。何も変更せず止めます', t; end if;
  end loop;

  -- 1. 追加の前の状態（権限・方針の数・行数・RLS）
  foreach t in array array['exec_report_threads', 'exec_report_dm_targets'] loop
    execute format('select count(*) from public.%I', t) into v_rows;
    v_before := v_before || jsonb_build_object(t, jsonb_build_object(
      'acl',      (select coalesce(c.relacl::text, '') from pg_class c where c.oid = ('public.' || t)::regclass),
      'rls',      (select c.relrowsecurity from pg_class c where c.oid = ('public.' || t)::regclass),
      'policies', (select count(*) from pg_policy p where p.polrelid = ('public.' || t)::regclass),
      'rows',     v_rows
    ));
  end loop;

  -- 2. 列の追加（空欄可・追加のみ）
  alter table public.exec_report_threads
    add column if not exists corporation_id uuid references public.corporations (id);
  alter table public.exec_report_dm_targets
    add column if not exists corporation_id uuid references public.corporations (id);
  comment on column public.exec_report_threads.corporation_id is '法人の印（空欄＝グループ共通）。切り離し用。使い始めるときは社長の承認が必要';
  comment on column public.exec_report_dm_targets.corporation_id is '法人の印（空欄＝グループ共通）。切り離し用。使い始めるときは社長の承認が必要';

  -- 3. 追加の後の状態
  foreach t in array array['exec_report_threads', 'exec_report_dm_targets'] loop
    execute format('select count(*) from public.%I', t) into v_rows;
    v_after := v_after || jsonb_build_object(t, jsonb_build_object(
      'acl',      (select coalesce(c.relacl::text, '') from pg_class c where c.oid = ('public.' || t)::regclass),
      'rls',      (select c.relrowsecurity from pg_class c where c.oid = ('public.' || t)::regclass),
      'policies', (select count(*) from pg_policy p where p.polrelid = ('public.' || t)::regclass),
      'rows',     v_rows
    ));
  end loop;

  -- 4. 守り: 何も変わっていなければ続行、違えば例外（全体を元に戻す）
  if v_before is distinct from v_after then
    raise exception '権限・方針・行数のどれかが変わりました。全体を元に戻します（前: % / 後: %）', v_before, v_after;
  end if;
  -- 既存の行はすべて空欄のまま
  if exists (select 1 from public.exec_report_threads where corporation_id is not null)
     or exists (select 1 from public.exec_report_dm_targets where corporation_id is not null) then
    raise exception '既存の行に法人の印が入っています。全体を元に戻します';
  end if;
end $$;

commit;

-- 確認（任意・読み取りだけ）: 2表とも corporation_id（uuid・空欄可）があり、権限の持ち主が変わっていないこと
--   select c.relname, a.attname, a.attnotnull, c.relrowsecurity, c.relacl::text
--   from pg_attribute a join pg_class c on c.oid = a.attrelid
--   where c.relname in ('exec_report_threads','exec_report_dm_targets') and a.attname = 'corporation_id';
