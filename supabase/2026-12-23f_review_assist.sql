-- 口コミの文章サポート（お客様の言葉だけをAIが整える）。2026-12-23。何度流しても同じ結果。戻し: 2026-12-23f_review_assist_rollback.sql
-- お客様が入れた文章は、どこにも保存しない（数えるのは回数だけ）。読み書きは Edge Function（service_role）だけ。
begin;
alter table public.shukyaku_brands add column if not exists review_assist boolean not null default false;  -- true の看板だけ、QRの先でサポート画面を出す

create table if not exists public.review_assist_usage (
  day date not null,
  brand_id uuid not null references public.shukyaku_brands(id) on delete cascade,
  visitor_hash text not null,      -- 日替わりの照合用の値（IPそのものではない）
  n int not null default 0,
  primary key (day, brand_id, visitor_hash)
);
alter table public.review_assist_usage enable row level security;
revoke all on public.review_assist_usage from public, anon, authenticated;
grant select, insert, update, delete on public.review_assist_usage to service_role;

-- 1回ぶん使ってよいか。上限: 1台1日30回（店のWi-Fiだと別の人が同じ値になりうるので多め）・1看板1日200回・全体1日1000回
create or replace function public.review_assist_take(p_brand uuid, p_visitor text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare d date := (now() at time zone 'Asia/Tokyo')::date; v_me int; v_brand int; v_all int;
begin
  perform pg_advisory_xact_lock(hashtext('review_assist'));
  select coalesce(sum(n) filter (where brand_id = p_brand and visitor_hash = p_visitor), 0),
         coalesce(sum(n) filter (where brand_id = p_brand), 0), coalesce(sum(n), 0)
    into v_me, v_brand, v_all from review_assist_usage where day = d;
  if v_me >= 30 or v_brand >= 200 or v_all >= 1000 then return false; end if;
  insert into review_assist_usage as u (day, brand_id, visitor_hash, n) values (d, p_brand, p_visitor, 1)
    on conflict (day, brand_id, visitor_hash) do update set n = u.n + 1;
  return true;
end $$;
revoke all on function public.review_assist_take(uuid, text) from public, anon, authenticated;
grant execute on function public.review_assist_take(uuid, text) to service_role;

insert into public.tenant_scope_registry (table_name, scope, key_kind, status, note)
values ('review_assist_usage', 'corp', 'none', 'excluded', '口コミの文章サポートの回数。service_role だけ')
on conflict (table_name) do nothing;
commit;
