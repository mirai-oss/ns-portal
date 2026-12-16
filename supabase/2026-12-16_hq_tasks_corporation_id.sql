-- ============================================================
-- 2026-12-16 担当E — 本部タスクに「会社の印（corporation_id）」を付ける（法人切り分け 24番・振り分け E①）
-- 【状態】社長承認のうえ 2026-12-16 本番適用済み（適用前に取り消す前提の予行あり）
-- 【理由】決まり16①「新しい表・画面・集計には、どの法人のデータかが分かる印を付ける」。本部タスクは今、会社の「名前」
--   （corp）だけで、法人の ID が無い。画面を会社で絞る・あとで鍵を付ける（RLS）ために、ID の印が要る。
-- 【現構造】hq_tasks.corp / hq_task_templates.corp は名前の文字（4社: LiveGate・SK・N-Style・トーホー）。
--   制約なし。タスク 617 件・テンプレート 36 件はすべて corporations.name と一致（不一致 0）。
--   hq_tasks を作る DB 関数は 21 本（他担当の分を含む）＋ Edge Function form-submit（corp を直書き）。
--   hq_tasks のトリガーは画面更新の合図（文ごとに1回）だけ。
-- 【変更】①hq_tasks・hq_task_templates に corporation_id（corporations.id を指す）を追加し、今ある行を名前から埋める
--   ②名前と ID をそろえる小さな前処理（トリガー hq_corp_sync）を両方の表に付ける:
--     ・ID が指定されたら、それを正として名前を合わせる ／ 名前だけ指定されたら、名前から ID を決める
--     ・見つからない名前は「法人が見つかりません」で止める（印の無いタスクを作らせない）
--   ③ID の列を空欄不可にする（①の埋めが済んだあと）／絞り込み用の索引を1本
--   → 作る側（21本の関数・Edge Function・画面）は今のまま corp の名前を渡して動く。変更が要るのは作った後の見え方だけ。
-- 【しないこと】誰が見られるか・できるか（RLS）は変えない（②の鍵付けは別の事前報告）。corp（名前）の列は残す。
-- 【影響】今の動きは変わらない。名前が法人マスターに無い行は作れなくなる（今は全件一致なので影響なし）。
-- 【戻し方】drop trigger if exists trg_hq_tasks_corp_sync on public.hq_tasks;
--   drop trigger if exists trg_hq_task_templates_corp_sync on public.hq_task_templates;
--   drop function if exists public.hq_corp_sync();
--   drop index if exists public.idx_hq_tasks_corporation;
--   alter table public.hq_tasks drop column if exists corporation_id;
--   alter table public.hq_task_templates drop column if exists corporation_id;
-- ============================================================
alter table public.hq_tasks add column if not exists corporation_id uuid references public.corporations(id);
alter table public.hq_task_templates add column if not exists corporation_id uuid references public.corporations(id);

-- 今ある行を名前から埋める（画面更新の合図は文ごとに1回なので、合図は2回だけ）
update public.hq_tasks t set corporation_id = c.id from public.corporations c where c.name = t.corp and t.corporation_id is null;
update public.hq_task_templates t set corporation_id = c.id from public.corporations c where c.name = t.corp and t.corporation_id is null;

create or replace function public.hq_corp_sync() returns trigger
language plpgsql
security definer
set search_path to 'public'
as $f$
declare v_id uuid; v_name text;
begin
  if new.corporation_id is not null
     and (tg_op = 'INSERT' or new.corporation_id is distinct from old.corporation_id) then
    select c.name into v_name from public.corporations c where c.id = new.corporation_id;
    if v_name is null then raise exception '法人が見つかりません（corporation_id）'; end if;
    new.corp := v_name;
  elsif tg_op = 'INSERT' or new.corp is distinct from old.corp or new.corporation_id is null then
    select c.id into v_id from public.corporations c where c.name = new.corp order by c.sort_order limit 1;
    if v_id is null then raise exception '法人が見つかりません: %', new.corp; end if;
    new.corporation_id := v_id;
  end if;
  return new;
end;
$f$;
revoke all on function public.hq_corp_sync() from public, anon, authenticated;

drop trigger if exists trg_hq_tasks_corp_sync on public.hq_tasks;
create trigger trg_hq_tasks_corp_sync before insert or update on public.hq_tasks
  for each row execute function public.hq_corp_sync();
drop trigger if exists trg_hq_task_templates_corp_sync on public.hq_task_templates;
create trigger trg_hq_task_templates_corp_sync before insert or update on public.hq_task_templates
  for each row execute function public.hq_corp_sync();

alter table public.hq_tasks alter column corporation_id set not null;
alter table public.hq_task_templates alter column corporation_id set not null;
create index if not exists idx_hq_tasks_corporation on public.hq_tasks (corporation_id, status);

select
  (select count(*) from public.hq_tasks where corporation_id is null) as "印なしのタスク",
  (select count(*) from public.hq_task_templates where corporation_id is null) as "印なしのテンプレート",
  (select count(*) from public.hq_tasks t join public.corporations c on c.id = t.corporation_id where c.name <> t.corp) as "名前とID が食い違うタスク",
  (select count(*) from pg_trigger where tgname in ('trg_hq_tasks_corp_sync', 'trg_hq_task_templates_corp_sync')) as "前処理の数";
