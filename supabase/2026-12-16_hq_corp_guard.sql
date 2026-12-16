-- ============================================================
-- 2026-12-16 担当E — 本部タスクの「処理」の前に、サーバーで法人を確かめる関数 hq_corp_guard（法人切り分け 24番 E①・司令塔の依頼⑤）
-- 【状態】事前報告（社長の承認前・本番へは未適用）。画面（tasks.html）は、この関数が無い間は確認を飛ばして従来どおり動く
-- 【理由】画面の変数だけに頼らず、処理のたびにサーバーで「その人がその法人を扱えるか（my_corp_ids）」「そのタスクがその法人のものか」を確かめる（依頼: 処理画面を選んだ法人で絞る）
-- 【現構造】処理（作成・完了・削除・工程の追加/削除など）は画面から表を直接書き換えている。法人の確認はまだ無い（鍵付け＝RLS は②で別途）
-- 【変更】新しい関数1本: hq_corp_guard(p_corporation_id, p_task_id default null)
--   ・ログインが無ければ止める／法人が空なら止める／その人が扱えない法人なら「この法人は扱えません」で止める
--   ・タスクを指定したときは、そのタスクの corporation_id が一致しなければ止める
--   ・何も書き換えない（読むだけ）。ログイン済みの人だけ実行できる（未ログインは不可）
--   ・成功したあとの記録は、画面が既存の corp_log_event を呼ぶ（この関数は記録しない）
-- 【しないこと】表への書き込みの強制（RLS）は変えない。他担当の関数（21本）にも触らない。
-- 【影響】画面から処理するとき、自分の担当会社以外のタスクは処理できなくなる（社長・本部は4社すべてに所属しているので変わらない）。
--   本番の現状（読み取り）: チーム長は1〜2社だけ所属。未完了18件のうち、所属外の会社の工程を担当しているチーム長が1件ある
--   （この1件は、その会社の所属を付けるか担当を変えるまで、画面からは完了できなくなる）。
-- 【戻し方】drop function if exists public.hq_corp_guard(uuid, uuid);（画面は関数が無ければ確認を飛ばす）
-- ============================================================
create or replace function public.hq_corp_guard(p_corporation_id uuid, p_task_id uuid default null)
returns void
language plpgsql
stable
security definer
set search_path to 'public'
as $f$
begin
  if auth.uid() is null then raise exception 'ログインが必要です'; end if;
  if p_corporation_id is null then raise exception '法人を選んでください'; end if;
  if p_corporation_id not in (select public.my_corp_ids()) then raise exception 'この法人は扱えません'; end if;
  if p_task_id is not null
     and not exists (select 1 from public.hq_tasks t where t.id = p_task_id and t.corporation_id = p_corporation_id) then
    raise exception 'このタスクは、その法人のものではありません';
  end if;
end;
$f$;
revoke all on function public.hq_corp_guard(uuid, uuid) from public, anon;
grant execute on function public.hq_corp_guard(uuid, uuid) to authenticated;

select
  (select count(*) from pg_proc where proname = 'hq_corp_guard' and pronamespace = 'public'::regnamespace) as "関数",
  has_function_privilege('anon', 'public.hq_corp_guard(uuid, uuid)', 'execute') as "未ログインで実行できる",
  has_function_privilege('authenticated', 'public.hq_corp_guard(uuid, uuid)', 'execute') as "ログイン済みで実行できる";
