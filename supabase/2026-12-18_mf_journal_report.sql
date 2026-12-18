-- MFの仕訳を読むだけの道具 mf-journal-report の結果置き場と、DBからの呼び出し関数（2026-12-18・担当C・社長OK「MFを読むだけの道具を作る」）
-- 結果は件数・月・部門・取引先の種類・同額かだけ（金額・摘要・取引先名は入れない）。anon/authenticated は読み書き不可。
-- 戻し方: drop function public.mf_journal_report_trigger(text[], text); drop table public.mf_journal_report_results;（Edge関数は delete）
begin;
create table if not exists public.mf_journal_report_results (
  id bigserial primary key,
  run_id uuid not null,
  tenant_id text not null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.mf_journal_report_results enable row level security;
revoke all on public.mf_journal_report_results from public, anon, authenticated;
revoke all on sequence public.mf_journal_report_results_id_seq from public, anon, authenticated;
create or replace function public.mf_journal_report_trigger(p_tenants text[] default null, p_from text default '2026-08-01')
returns bigint language plpgsql security definer set search_path to 'public', 'net', 'extensions' as $function$
declare c_fn constant text := 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/mf-journal-report'; v_secret text; v_req bigint; v_body jsonb;
begin
  select value into v_secret from app_secrets where key = 'notify_slack_secret';
  if v_secret is null or length(trim(v_secret)) = 0 then raise exception 'notify_slack_secret が未設定です'; end if;
  v_body := jsonb_build_object('op', 'run', 'from', p_from);
  if p_tenants is not null then v_body := v_body || jsonb_build_object('tenants', to_jsonb(p_tenants)); end if;
  select net.http_post(url := c_fn, headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', trim(v_secret)), body := v_body, timeout_milliseconds := 150000) into v_req;
  return v_req;
end $function$;
revoke all on function public.mf_journal_report_trigger(text[], text) from public, anon, authenticated;
commit;
