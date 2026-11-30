-- ============================================================
-- 2026-12-01 担当E — 本部タスクのコメントを、書いた本人が編集できるようにする
-- 【状態】社長承認のうえ 2026-12-01 本番適用済み
-- 【理由】社長依頼「コメントを編集できるように。編集したら編集済み（日時）を表示」
-- 【現構造】hq_task_comments(id, task_id, body, mentions, created_by, created_at)。読む・追加・削除の
--   ルールだけがあり、変更は誰もできない。トリガーなし
-- 【変更】①列 edited_at（編集した日時・空欄可）を追加 ②関数 hq_edit_comment を新設
--   ・書いた本人（有効なユーザーで、タスクが見える人）だけが、本文とメンションを変えられる
--   ・日時はサーバー側で入れる。本文が変わったときだけ「編集済み」になる
--   ・編集で新しく足した人にだけ通知する（前から入っている人には送り直さない）。
--     通知は既存の hq_notify_comment をそのまま使う（関数は変更しない）
--   ・変更のルール（update policy）は増やさない＝この関数を通した変更だけ
-- 【影響】既存のコメント・通知の関数・Slack/Chatwork の仕組みは無変更
-- 【戻し方】drop function if exists public.hq_edit_comment(uuid, text, uuid[]);
--   alter table public.hq_task_comments drop column if exists edited_at;
-- ============================================================
alter table public.hq_task_comments add column if not exists edited_at timestamptz;

create or replace function public.hq_edit_comment(p_comment_id uuid, p_body text, p_mentions uuid[] default '{}')
returns table(channel_kind text, target text, keyword text, title text, body text)
language plpgsql
security definer
set search_path to 'public'
as $f$
#variable_conflict use_column
declare
  v_c public.hq_task_comments%rowtype;
  v_body text := btrim(coalesce(p_body, ''));
  v_new uuid[];
begin
  select * into v_c from public.hq_task_comments c where c.id = p_comment_id for update;
  if v_c.id is null then raise exception 'コメントが見つかりません'; end if;
  if auth.uid() is null or v_c.created_by is distinct from auth.uid()
     or not exists (select 1 from public.users u where u.id = auth.uid() and u.is_active)
     or not coalesce(public.hq_task_visible(v_c.task_id), false) then
    raise exception '編集できるのは、書いた本人だけです';
  end if;
  if v_body = '' and not exists (select 1 from public.hq_task_comment_files f where f.comment_id = v_c.id) then
    raise exception 'コメントを入力してください';
  end if;

  select coalesce(array_agg(distinct u.id), '{}') into v_new from public.users u
   where u.id = any(coalesce(p_mentions, '{}')) and u.is_active and u.id <> auth.uid()
     and not (u.id = any(coalesce(v_c.mentions, '{}')));

  if v_body = v_c.body and cardinality(v_new) = 0 then return; end if;

  if cardinality(v_new) > 0 then
    -- 通知の関数はコメントに入っている人へ送るので、一時的に新しい人だけにしてから呼ぶ（同じ処理の中で元に足し直す）
    update public.hq_task_comments set body = v_body, mentions = v_new where id = v_c.id;
    begin
      return query select * from public.hq_notify_comment(v_c.id);
    exception when others then
      raise warning 'hq_edit_comment: 通知に失敗（編集は保存します）: %', sqlerrm;
    end;
  end if;

  update public.hq_task_comments
     set body = v_body,
         mentions = coalesce(v_c.mentions, '{}') || v_new,
         edited_at = case when v_body is distinct from v_c.body then now() else v_c.edited_at end
   where id = v_c.id;
end;
$f$;

revoke all on function public.hq_edit_comment(uuid, text, uuid[]) from public, anon;
grant execute on function public.hq_edit_comment(uuid, text, uuid[]) to authenticated;

select
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'hq_task_comments' and column_name = 'edited_at') as "列",
  (select count(*) from pg_proc where proname = 'hq_edit_comment' and pronamespace = 'public'::regnamespace) as "関数",
  has_function_privilege('anon', 'public.hq_edit_comment(uuid, text, uuid[])', 'execute') as "未ログインで実行できる",
  has_function_privilege('authenticated', 'public.hq_edit_comment(uuid, text, uuid[])', 'execute') as "ログイン済みで実行できる";
