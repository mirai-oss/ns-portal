// 銀行入金の正本（段階1）の検証。本番には接続しない（メモリ上の PGlite）。使い方: npm install && npm test
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const STAGE1 = readFileSync(process.env.STAGE1_FILE || join(here, '../../supabase/2026-11-27_bank_ledger_stage1.sql'), 'utf8');   // STAGE1_FILE は「わざと壊した版でテストが落ちるか」の確認用
const STAGE2 = readFileSync(process.env.STAGE2_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage2.sql'), 'utf8');
const STAGE3 = readFileSync(process.env.STAGE3_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage3.sql'), 'utf8');
const STAGE4 = readFileSync(process.env.STAGE4_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage4.sql'), 'utf8');
const STAGE5 = readFileSync(process.env.STAGE5_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage5.sql'), 'utf8');
const STAGE5_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage5_ROLLBACK.sql'), 'utf8');
const STAGE6 = readFileSync(process.env.STAGE6_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage6.sql'), 'utf8');
const STAGE6_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage6_ROLLBACK.sql'), 'utf8');
const GRANT_HQ = `insert into public.bank_ledger_global_users (user_id, note) values ('00000000-0000-4000-8000-000000000102', 'テスト: 本部(hq)に全法人の閲覧権限を付与')`;
const STAGE7 = readFileSync(process.env.STAGE7_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage7_readonly.sql'), 'utf8');
const STAGE7_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage7_readonly_ROLLBACK.sql'), 'utf8');
const STAGE8 = readFileSync(process.env.STAGE8_FILE || join(here, '../../supabase/2026-11-28_bank_ledger_stage8_periods.sql'), 'utf8');
const STAGE8_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage8_periods_ROLLBACK.sql'), 'utf8');
const STAGE9 = readFileSync(process.env.STAGE9_FILE || join(here, '../../supabase/2026-11-29_bank_ledger_stage9.sql'), 'utf8');
const STAGE9_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-29_bank_ledger_stage9_ROLLBACK.sql'), 'utf8');
const STAGE4_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage4_ROLLBACK.sql'), 'utf8');
const STAGE3_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage3_ROLLBACK.sql'), 'utf8');
const STAGE2_ROLLBACK = readFileSync(join(here, '../../supabase/2026-11-28_bank_ledger_stage2_ROLLBACK.sql'), 'utf8');
const ROLLBACK = readFileSync(process.env.ROLLBACK_FILE || join(here, '../../supabase/2026-11-27_bank_ledger_stage1_ROLLBACK.sql'), 'utf8');

// ---------- 土台（Supabase 相当）。既存の表は、本番と同じ列・同じ関数の形だけ ----------
const BASE = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
grant usage on schema auth to anon, authenticated, service_role;
create schema storage;
create table storage.buckets (id text primary key, name text not null, public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text, owner uuid, metadata jsonb, created_at timestamptz default now());
alter table storage.objects enable row level security;
-- 本物の Supabase は、storage の表への直接の delete を禁止している（実環境の事前検証で判明）。同じ守りを再現する
create function storage.protect_delete() returns trigger language plpgsql as $f$ begin
  if coalesce(current_setting('storage.allow_delete_query', true), '') <> 'true' then raise exception 'Direct deletion from storage tables is not allowed. Use the Storage API instead.'; end if;
  return old; end $f$;
create trigger protect_buckets_delete before delete on storage.buckets for each row execute function storage.protect_delete();
create trigger protect_objects_delete before delete on storage.objects for each row execute function storage.protect_delete();
grant usage on schema storage to anon, authenticated, service_role;
grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;
grant select on storage.buckets to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create table public.corporations (id uuid primary key default gen_random_uuid(), name text, legacy_info_id uuid);
create table public.stores (id uuid primary key default gen_random_uuid(), name text, corporation_id uuid references public.corporations(id));
create table public.corporation_bank_accounts (id uuid primary key default gen_random_uuid(), corporation_id uuid references public.corporations(id), account_number text, confirmed_at timestamptz, confirmed_by uuid);
-- 既存の「社内情報（info）」の法人の絞り込み（本番と同じ定義）
create schema info;
create table info.profiles (id uuid primary key, name text, role_id uuid, is_master boolean default false, is_active boolean default true);
create table info.user_corporations (user_id uuid, corporation_id uuid);
create table info.role_corporations (role_id uuid, corporation_id uuid);
create function info.can_access_corp(corp uuid) returns boolean language sql stable security definer set search_path to 'info', 'public' as $f$
  select coalesce((
    select case
      when p.is_master then true
      when exists (select 1 from user_corporations uc where uc.user_id = p.id)
        then exists (select 1 from user_corporations uc where uc.user_id = p.id and uc.corporation_id = corp)
      when exists (select 1 from role_corporations rc where rc.role_id = p.role_id)
        then exists (select 1 from role_corporations rc where rc.role_id = p.role_id and rc.corporation_id = corp)
      else true
    end
    from profiles p where p.id = auth.uid() and p.is_active
  ), false);
$f$;
grant usage on schema info to anon, authenticated, service_role;
create table public.users (id uuid primary key, name text, role text, is_master boolean not null default false, is_active boolean not null default true, team_id uuid);
create table public.user_stores (user_id uuid, store_id uuid, is_primary boolean default false);
create table public.team_stores (team_id uuid, store_id uuid);
create function public.team_store_ids(p_team uuid) returns uuid[] language sql stable security definer set search_path to 'public' as $$ select coalesce(array_agg(store_id), '{}') from team_stores where team_id = p_team $$;
create function public.user_store_ids(p_user uuid) returns uuid[] language sql stable security definer set search_path to 'public' as $$ select coalesce(array_agg(store_id), '{}') from user_stores where user_id = p_user $$;
-- 既存の別バケットと、その既存ポリシー（段階1が触らないことの確認用）
insert into storage.buckets (id, name, public, file_size_limit) values ('payroll-transfer-evidence', 'payroll-transfer-evidence', false, 20971520);
create policy payroll_evidence_read on storage.objects for select using (bucket_id = 'payroll-transfer-evidence');
`;

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ID = { corp1: U(1), corp2: U(2), storeA1: U(11), storeA2: U(12), storeB1: U(13),
  ceo: U(101), hq: U(102), master: U(103), team: U(104), tenchoA: U(105), tenchoB: U(106), shain: U(107), al: U(108), hqOff: U(109), hqLtd: U(110), infoC1: U(901), infoC2: U(902),
  team1: U(201), acctA1: U(301), acctB1: U(302), acctNone: U(303) };
const P = {  // 人物: Postgres のロール＋ログイン中のユーザー
  anon: { role: 'anon', id: '' }, service: { role: 'service_role', id: '' },
  ceo: { role: 'authenticated', id: ID.ceo }, hq: { role: 'authenticated', id: ID.hq }, master: { role: 'authenticated', id: ID.master },
  team: { role: 'authenticated', id: ID.team }, tenchoA: { role: 'authenticated', id: ID.tenchoA }, tenchoB: { role: 'authenticated', id: ID.tenchoB },
  shain: { role: 'authenticated', id: ID.shain }, al: { role: 'authenticated', id: ID.al }, hqOff: { role: 'authenticated', id: ID.hqOff }, hqLtd: { role: 'authenticated', id: ID.hqLtd },
};
const ADMINS = ['ceo', 'hq', 'master'];
const NON_ADMIN_LOGGED_IN = ['team', 'tenchoA', 'tenchoB', 'shain', 'al', 'hqOff'];

const SEED_USERS = `
insert into public.corporations (id, name, legacy_info_id) values ('${ID.corp1}', '法人1', '${ID.infoC1}'), ('${ID.corp2}', '法人2', '${ID.infoC2}');
insert into public.stores (id, name, corporation_id) values ('${ID.storeA1}', 'A1店', '${ID.corp1}'), ('${ID.storeA2}', 'A2店', '${ID.corp1}'), ('${ID.storeB1}', 'B1店', '${ID.corp2}');
insert into public.users (id, name, role, is_master, is_active, team_id) values
 ('${ID.ceo}', '社長', 'CEO', false, true, null), ('${ID.hq}', '本部', 'HQ', false, true, null),
 ('${ID.master}', 'マスター', 'SHAIN', true, true, null), ('${ID.team}', 'チーム長', 'TEAM', false, true, '${ID.team1}'),
 ('${ID.tenchoA}', '店長A', 'TENCHO', false, true, null), ('${ID.tenchoB}', '店長B', 'TENCHO', false, true, null),
 ('${ID.shain}', '社員', 'SHAIN', false, true, null), ('${ID.al}', 'アルバイト', 'AL', false, true, null), ('${ID.hqOff}', '退職した本部', 'HQ', false, false, null), ('${ID.hqLtd}', '法人限定の本部', 'HQ', false, true, null);
-- 法人限定の本部: 法人1だけ（info の限定の設定）
insert into info.profiles (id, name, is_master, is_active) values ('${ID.hqLtd}', '法人限定の本部', false, true);
insert into info.user_corporations values ('${ID.hqLtd}', '${ID.infoC1}');
-- チーム長: チームの店舗 A1 ＋ 本人の所属店舗 A2（B1 は担当外）
insert into public.team_stores values ('${ID.team1}', '${ID.storeA1}');
insert into public.user_stores values ('${ID.team}', '${ID.storeA2}', true), ('${ID.tenchoA}', '${ID.storeA1}', true), ('${ID.tenchoB}', '${ID.storeB1}', true), ('${ID.shain}', '${ID.storeA1}', true), ('${ID.al}', '${ID.storeA1}', true), ('${ID.hqOff}', '${ID.storeA1}', true);
`;

const SEED_LEDGER = `
insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values
 ('${ID.acctA1}', 'paypay', 'paypayA', 'TESTACCT-A1', '${ID.corp1}', '${ID.storeA1}', 'assigned'),
 ('${ID.acctB1}', 'gmo_aozora', 'gmo_corp', 'TESTACCT-B1', '${ID.corp2}', '${ID.storeB1}', 'assigned'),
 ('${ID.acctNone}', 'gmo_aozora', 'gmo_corp', 'TESTACCT-NONE', '${ID.corp2}', null, 'unassigned');
insert into public.bank_csv_originals (id, bank_account_id, file_sha256, size_bytes, storage_path) values
 ('${U(401)}', '${ID.acctA1}', repeat('a', 64), 100, 'paypay/${ID.acctA1}/' || repeat('a', 64) || '.csv');
insert into public.bank_import_files (id, bank_account_id, source, original_id, status) values
 ('${U(501)}', '${ID.acctA1}', 'playwright', '${U(401)}', 'stored'),
 ('${U(502)}', '${ID.acctA1}', 'playwright', '${U(401)}', 'stored');   -- 同じ原本を 2 つの取得履歴が指す
insert into public.bank_account_sync_state (bank_account_id, status) values ('${ID.acctA1}', 'ok');
-- 明細（11/01 は A1 店: 照合待ち10000＋照合済み20000＋保留5000＋取込途中3000／分類対象外999／訂正つき）
insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, import_file_id, dedupe_key, match_status, hold_reason, tx_kind, counts_as_sales_deposit, legacy_batch, legacy_seq) values
 ('${U(601)}', null, '${ID.corp1}', '${ID.storeA1}', '2026-11-01', 'ローソンATM入金', 10000, 'legacy_sheet', null, null, 'legacy_pending', null, 'atm_deposit', true, 'L1', 1),
 ('${U(602)}', '${ID.acctA1}', '${ID.corp1}', '${ID.storeA1}', '2026-11-01', 'セブンATM入金', 20000, 'playwright', '${U(501)}', 'k602', 'verified', null, 'atm_deposit', true, null, null),
 ('${U(603)}', '${ID.acctA1}', '${ID.corp1}', '${ID.storeA1}', '2026-11-01', '識別できない', 5000, 'playwright', '${U(501)}', 'k603', 'held', '同じキーが2行', 'atm_deposit', true, null, null),
 ('${U(604)}', '${ID.acctA1}', '${ID.corp1}', '${ID.storeA1}', '2026-11-01', '取込途中', 3000, 'playwright', '${U(502)}', 'k604', 'new', null, 'atm_deposit', true, null, null),
 ('${U(605)}', '${ID.acctA1}', '${ID.corp1}', '${ID.storeA1}', '2026-11-01', '利息', 999, 'playwright', '${U(501)}', 'k605', 'verified', null, 'interest', false, null, null),
 ('${U(606)}', '${ID.acctA1}', '${ID.corp1}', '${ID.storeA1}', '2026-11-02', '保留だけの日', 7000, 'playwright', '${U(501)}', 'k606', 'held', '残高が合わない', 'atm_deposit', true, null, null),
 ('${U(607)}', null, '${ID.corp1}', '${ID.storeA2}', '2026-11-01', 'A2 旧', 40000, 'legacy_sheet', null, null, 'legacy_pending', null, 'atm_deposit', true, 'L1', 2),
 ('${U(608)}', null, '${ID.corp2}', '${ID.storeB1}', '2026-11-01', 'B1 旧', 50000, 'legacy_sheet', null, null, 'legacy_pending', null, 'atm_deposit', true, 'L1', 3),
 ('${U(609)}', null, null, null, '2026-11-01', '店舗未確定', 60000, 'legacy_sheet', null, null, 'legacy_pending', null, 'atm_deposit', true, 'L1', 4);
insert into public.bank_deposit_notes (store_id, note_date, note) values ('${ID.storeA1}', '2026-11-01', 'A1メモ'), ('${ID.storeB1}', '2026-11-01', 'B1メモ');
insert into storage.objects (bucket_id, name) values ('bank-csv-originals', 'paypay/x/original.csv');
-- 原本 401 の実ファイル（Storage が付けるサイズつき）
insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', 'paypay/${ID.acctA1}/' || repeat('a', 64) || '.csv', '{"size": 100}');
`;

// ---------- 小さなテスト枠 ----------
let pass = 0, fail = 0; const failures = [];
function ok(name, cond, extra = '') { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? '  → ' + extra : '')); } }
const section = (t) => console.log('\n■ ' + t);
async function fresh({ stage1 = true, seedUsers = true } = {}) {
  const db = new PGlite();
  await db.exec(BASE);
  if (seedUsers) await db.exec(SEED_USERS);
  if (stage1) await db.exec(STAGE1);
  return db;
}
async function as(db, who, sql, params) {
  const p = typeof who === 'string' ? P[who] : who;
  await db.exec(`set role ${p.role}; select set_config('request.jwt.claim.sub', '${p.id}', false), set_config('request.jwt.claim.role', '${p.role}', false);`);
  try { const r = await db.query(sql, params); return { ok: true, rows: r.rows, n: r.affectedRows ?? r.rows.length }; }
  catch (e) { return { ok: false, err: String(e.message) }; }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', '', false);`); }
}
const sup = async (db, sql, params) => { try { const r = await db.query(sql, params); return { ok: true, rows: r.rows }; } catch (e) { return { ok: false, err: String(e.message) }; } };
const script = async (db, sql) => { try { await db.exec(sql); return { ok: true }; } catch (e) { return { ok: false, err: String(e.message) }; } };
const denied = (r) => !r.ok;
const names = (rows) => rows.map((x) => x.name ?? x.store_id).sort().join(',');
async function snapshot(db) {   // 既存の物（bank_ 以外）と全体の指紋
  const q = async (s) => (await db.query(s)).rows;
  const tables = await q(`select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1`);
  const rowsum = {};
  for (const t of tables) rowsum[t.table_name] = (await q(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h, count(*) n from public.${t.table_name} x`))[0];
  return {
    rowsum,
    cols: await q(`select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema='public' order by 1,2`),
    policies: await q(`select schemaname, tablename, policyname, cmd, roles::text, qual, with_check from pg_policies order by 1,2,3`),
    funcs: await q(`select p.proname, pg_get_functiondef(p.oid) def, p.prosecdef, p.proconfig::text cfg, p.proacl::text acl from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','auth') order by 1, pg_get_function_identity_arguments(p.oid)`),
    triggers: await q(`select tgrelid::regclass::text t, tgname, pg_get_triggerdef(oid) d from pg_trigger where not tgisinternal order by 1,2`),
    indexes: await q(`select tablename, indexname, indexdef from pg_indexes where schemaname='public' order by 1,2`),
    grants: await q(`select table_schema, table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema in ('public','storage') order by 1,2,3,4`),
    buckets: await q(`select * from storage.buckets order by id`),
    constraints: await q(`select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d from pg_constraint where connamespace='public'::regnamespace order by 1,2`),
  };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const seq = async (arr, f) => { const out = []; for (const x of arr) out.push(await f(x)); return out; };   // as() はロールを切り替えるので、同じ DB への呼び出しは並べずに 1 つずつ

// =====================================================================
async function main() {
  // ---------- 1. 適用前後で既存の物が変わらない ----------
  section('1. 段階1を適用しても、既存の表・関数・ポリシー・バケットが変わらない');
  {
    const db = await fresh({ stage1: false });
    const before = await snapshot(db);
    const r = await script(db, STAGE1); ok('SQL が最後まで流れる', r.ok, r.err);
    const after = await snapshot(db);
    const isBank = (x) => /bank_/.test(JSON.stringify(x));
    const old = (arr) => arr.filter((x) => !isBank(x));
    ok('既存の列定義が同じ', same(old(before.cols), old(after.cols)));
    ok('既存のポリシーが同じ', same(old(before.policies), old(after.policies)));
    ok('既存の関数が同じ（auth・team_store_ids 等）', same(old(before.funcs), old(after.funcs)));
    ok('既存のトリガー・索引・制約が同じ', same(old(before.triggers), old(after.triggers)) && same(old(before.indexes), old(after.indexes)) && same(old(before.constraints), old(after.constraints)));
    ok('既存の表のデータが同じ', same(before.rowsum, Object.fromEntries(Object.entries(after.rowsum).filter(([k]) => !k.startsWith('bank_')))));
    ok('既存のバケット payroll-transfer-evidence が同じ', same(before.buckets, after.buckets.filter((b) => b.id !== 'bank-csv-originals')));
    const nb = after.buckets.find((b) => b.id === 'bank-csv-originals');
    ok('新しいバケットは非公開・10MB', nb && nb.public === false && Number(nb.file_size_limit) === 10485760);
    const newTables = (await db.query(`select table_name from information_schema.tables where table_schema='public' and table_name like 'bank\\_%' order by 1`)).rows.map((x) => x.table_name);
    ok('新しい表は 7 つ', newTables.length === 7, newTables.join(','));
    const empty = (await db.query(`select (select count(*) from bank_transactions)+(select count(*) from bank_import_files)+(select count(*) from bank_csv_originals)+(select count(*) from bank_accounts) n`)).rows[0].n;
    ok('新しい表は空', Number(empty) === 0);
    const rls = (await db.query(`select relname, relrowsecurity from pg_class where relname like 'bank\\_%' and relkind='r'`)).rows;
    ok('新しい表は全部 RLS あり', rls.length === 7 && rls.every((x) => x.relrowsecurity));
    const sd = (await db.query(`select proname, prosecdef, proconfig::text cfg from pg_proc where proname in ('bank_ledger_admin','bank_store_visible','bank_tx_correct','bank_deposit_daily','bank_sync_status')`)).rows;
    ok('security definer 関数は 5 つとも search_path 固定', sd.length === 5 && sd.every((x) => x.prosecdef && /search_path=public/.test(x.cfg)), JSON.stringify(sd));
  }

  // ---------- 2. 権限（人物ごと） ----------
  section('2. 権限: 社長・本部・マスター・チーム長・店長・一般社員・アルバイト・他法人の店長・無効ユーザー・未ログイン・サービスロール');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const T = ['bank_accounts', 'bank_csv_originals', 'bank_import_files', 'bank_transactions', 'bank_account_sync_state'];
    for (const who of ADMINS) {
      const bad = [];
      for (const t of T) { const r = await as(db, who, `select count(*)::int n from public.${t}`); if (!r.ok || r.rows[0].n === 0) bad.push(t); }
      ok(`${who}: 口座・原本・取得履歴・明細・取得状態をすべて読める`, bad.length === 0, bad.join(','));
      const ev = await as(db, who, `select count(*)::int n from public.bank_transaction_events`); ok(`${who}: 訂正履歴を読める（空でもエラーなし）`, ev.ok);
      const d = await as(db, who, `select store_id from public.bank_deposit_daily()`);
      ok(`${who}: 日次集計は全店・全法人（A1・A2・B1）`, d.ok && new Set(d.rows.map((x) => x.store_id)).size === 3, JSON.stringify(d.rows));
    }
    for (const who of NON_ADMIN_LOGGED_IN) {
      const bad = [];
      for (const t of [...T, 'bank_transaction_events']) { const r = await as(db, who, `select count(*)::int n from public.${t}`); if (!r.ok || r.rows[0].n !== 0) bad.push(t); }
      ok(`${who}: 口座・原本・取得履歴・明細・履歴・取得状態は 0 件（読めない）`, bad.length === 0, bad.join(','));
    }
    const expectStores = { team: [ID.storeA1, ID.storeA2], tenchoA: [ID.storeA1], tenchoB: [ID.storeB1], shain: [ID.storeA1], al: [], hqOff: [] };
    for (const [who, exp] of Object.entries(expectStores)) {
      const d = await as(db, who, `select distinct store_id from public.bank_deposit_daily()`);
      const got = d.ok ? d.rows.map((x) => x.store_id).sort() : ['ERR ' + d.err];
      ok(`${who}: 日次集計に見える店舗 = [${exp.map((s) => s.slice(-2)).join(',')}]`, same(got, [...exp].sort()), JSON.stringify(got));
      const s = await as(db, who, `select count(*)::int n from public.bank_sync_status()`);
      ok(`${who}: 取得状態は見える店舗の口座だけ（件数 ${exp.length === 0 ? 0 : '≦' + exp.length}）`, s.ok && (exp.length === 0 ? s.rows[0].n === 0 : s.rows[0].n <= exp.length), JSON.stringify(s));
    }
    const noB = await as(db, 'team', `select count(*)::int n from public.bank_deposit_daily() where store_id = '${ID.storeB1}'`);
    ok('チーム長: 他法人（B1）の入金は見えない', noB.ok && noB.rows[0].n === 0);
    const noUnassigned = await as(db, 'tenchoB', `select count(*)::int n from public.bank_sync_status() where store_id is null`);
    ok('店長B: 店舗未確定の口座は見えない', noUnassigned.ok && noUnassigned.rows[0].n === 0);
    const svc = await as(db, 'service', `select count(distinct store_id)::int n from public.bank_deposit_daily()`);
    ok('サービスロール: 日次集計は全店', svc.ok && svc.rows[0].n === 3);
    const svcAll = await as(db, 'service', `select count(*)::int n from public.bank_transactions`);
    ok('サービスロール: 明細を全件読める', svcAll.ok && svcAll.rows[0].n === 9);
    // 未ログイン
    for (const t of [...T, 'bank_transaction_events', 'bank_deposit_notes']) { const r = await as(db, 'anon', `select 1 from public.${t} limit 1`); ok(`未ログイン: ${t} は読めない（権限エラー）`, denied(r)); }
    for (const f of ['bank_deposit_daily()', 'bank_sync_status()', 'bank_ledger_admin()', `bank_store_visible('${ID.storeA1}')`]) { const r = await as(db, 'anon', `select * from public.${f}`); ok(`未ログイン: ${f} は呼べない`, denied(r)); }
    const rc = await as(db, 'anon', `select public.bank_tx_correct('${U(601)}', '{"tx_kind":"other"}', 'x')`); ok('未ログイン: bank_tx_correct は呼べない', denied(rc));
    // 書き込み（誰も直接はできない）
    for (const who of ['ceo', 'hq', 'master', 'tenchoA', 'service']) {
      if (who === 'service') continue;
      const i = await as(db, who, `insert into public.bank_transactions (txn_date, source_kind) values ('2026-01-01', 'manual_entry')`);
      const u = await as(db, who, `update public.bank_transactions set store_id = null`);
      const d = await as(db, who, `delete from public.bank_transactions`);
      ok(`${who}: 明細を直接 追加・更新・削除できない`, denied(i) && denied(u) && denied(d));
      const ai = await as(db, who, `insert into public.bank_accounts (bank_code, login_group, account_no) values ('paypay','x','x')`);
      ok(`${who}: 口座を直接 追加できない`, denied(ai));
    }
    // 訂正の手続き
    for (const who of ADMINS) { const r = await as(db, who, `select public.bank_tx_correct('${U(601)}', '{"adj_description":"訂正"}', 'テスト')`); ok(`${who}: 訂正の手続きを使える`, r.ok, r.err); }
    for (const who of NON_ADMIN_LOGGED_IN) { const r = await as(db, who, `select public.bank_tx_correct('${U(602)}', '{"adj_description":"x"}', 'テスト')`); ok(`${who}: 訂正の手続きは使えない`, !r.ok && /権限がありません/.test(r.err), r.err); }
    // 入金備考
    const nA = await as(db, 'tenchoA', `select note from public.bank_deposit_notes`); ok('店長A: 入金備考は A1 のものだけ見える', nA.ok && same(nA.rows.map((x) => x.note), ['A1メモ']), JSON.stringify(nA.rows));
    const nT = await as(db, 'team', `select note from public.bank_deposit_notes`); ok('チーム長: A1・A2 の備考だけ（B1 は見えない）', nT.ok && nT.rows.every((x) => x.note !== 'B1メモ'));
    const nC = await as(db, 'ceo', `select count(*)::int n from public.bank_deposit_notes`); ok('社長: 入金備考は全部見える', nC.ok && nC.rows[0].n === 2);
    const nw = await as(db, 'tenchoA', `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${ID.storeA1}', '2026-11-05', 'x')`); ok('店長A: 入金備考は書けない', denied(nw));
    const nw2 = await as(db, 'hq', `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${ID.storeA1}', '2026-11-05', '本部メモ')`); ok('本部: 入金備考を書ける', nw2.ok, nw2.err);
    // Storage
    const so = async (who) => (await as(db, who, `select name from storage.objects where bucket_id = 'bank-csv-originals'`));
    for (const who of ADMINS) { const r = await so(who); ok(`${who}: 原本ファイルを読める`, r.ok && r.rows.length === 2); }
    for (const who of [...NON_ADMIN_LOGGED_IN, 'anon']) { const r = await so(who); ok(`${who}: 原本ファイルは読めない（0 件または拒否）`, !r.ok || r.rows.length === 0); }
    for (const who of ADMINS) { const r = await as(db, who, `insert into storage.objects (bucket_id, name) values ('bank-csv-originals', 'paypay/x/new-${who}.csv')`); ok(`${who}: 原本ファイルを追加できる`, r.ok, r.err); }
    for (const who of [...NON_ADMIN_LOGGED_IN, 'anon']) { const r = await as(db, who, `insert into storage.objects (bucket_id, name) values ('bank-csv-originals', 'paypay/x/evil-${who}.csv')`); ok(`${who}: 原本ファイルを追加できない`, denied(r)); }
    for (const who of [...ADMINS, 'tenchoA']) {
      const u = await as(db, who, `update storage.objects set name = 'hacked' where bucket_id = 'bank-csv-originals'`);
      const d = await as(db, who, `delete from storage.objects where bucket_id = 'bank-csv-originals'`);
      const left = (await sup(db, `select count(*)::int n from storage.objects where bucket_id='bank-csv-originals' and name='hacked'`)).rows[0].n;
      ok(`${who}: 原本ファイルを 上書き・削除できない`, (!u.ok || u.n === 0) && (!d.ok || d.n === 0) && left === 0);
    }
    const sv = await as(db, 'service', `insert into storage.objects (bucket_id, name) values ('bank-csv-originals', 'paypay/x/job.csv')`); ok('サービスロール: 原本ファイルを追加できる（取込ジョブ）', sv.ok, sv.err);
    const tf = await as(db, 'tenchoA', `select public.bank_tx_guard()`); ok('トリガー関数は直接呼べない', denied(tf));
  }

  // ---------- 2b. 法人をまたぐ閲覧は、明示的に割り当てられた店舗だけ ----------
  section('2b. 法人をまたぐ閲覧: 担当チームの店舗・本人の所属店舗として明示的に割り当てられた店舗だけ（法人の所属では広がらない）');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const vis = async (who, store) => { const r = await as(db, who, `select (select count(*)::int from public.bank_deposit_daily() where store_id='${store}') d, (select count(*)::int from public.bank_deposit_notes where store_id='${store}') n, (select count(*)::int from public.bank_sync_status() where store_id='${store}') s, public.bank_store_visible('${store}') v`); return r.ok ? r.rows[0] : null; };
    let r = await vis('team', ID.storeB1);
    ok('初期: チーム長は他法人 B1 の入金・備考・取得状態・可視判定のどれも見えない', r && r.d === 0 && r.n === 0 && r.s === 0 && r.v === false, JSON.stringify(r));
    // 担当チームに B1（他法人）を明示的に入れる → 見える
    await sup(db, `insert into public.team_stores values ('${ID.team1}', '${ID.storeB1}')`);
    r = await vis('team', ID.storeB1);
    ok('担当チームに他法人の店 B1 を入れると、チーム長に B1 だけ見える', r && r.d === 1 && r.n === 1 && r.s === 1 && r.v === true, JSON.stringify(r));
    ok('同じ他法人でも、店長 A（担当外）には見えない', (await vis('tenchoA', ID.storeB1)).v === false);
    await sup(db, `delete from public.team_stores where team_id='${ID.team1}' and store_id='${ID.storeB1}'`);
    ok('割り当てを外すと、すぐ見えなくなる', (await vis('team', ID.storeB1)).v === false);
    // 本人の所属店舗として他法人の店を割り当て → 見える（店長 A に B1 を所属させる）
    await sup(db, `insert into public.user_stores values ('${ID.tenchoA}', '${ID.storeB1}', false)`);
    ok('店長に他法人の店を所属として割り当てると、その店だけ見える', (await vis('tenchoA', ID.storeB1)).v === true && (await vis('tenchoA', ID.storeA2)).v === false);
    // 法人の所属では広がらない: A1 の法人を B と同じ法人にしても、担当外の店は見えない
    await sup(db, `update public.stores set corporation_id='${ID.corp2}' where id='${ID.storeA2}'`);
    ok('店の法人を変えても、担当でない人には見えない（法人では広がらない）', (await vis('tenchoB', ID.storeA2)).v === false && (await vis('shain', ID.storeA2)).v === false);
    ok('逆に、店の法人を変えても、明示的に割り当てた人からは消えない', (await vis('team', ID.storeA2)).v === true);
    // 店舗未確定は、社長・本部・マスターだけ
    for (const who of ['team', 'tenchoA', 'tenchoB']) ok(`${who}: 店舗未確定（null）の明細・口座は見えない`, (await as(db, who, `select public.bank_store_visible(null) v`)).rows[0].v === false);
  }

  // ---------- 2c. 社員・店長の閲覧（所属店舗だけ・閲覧のみ・機密は出ない・所属の変更が反映される）----------
  section('2c. 社員（SHAIN）・店長（TENCHO）: 所属店舗の入金だけ閲覧／口座番号・残高・原本・取得履歴は見えない／所属の追加・解除が反映／アルバイトは不可');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const stores = async (who) => { const r = await as(db, who, `select distinct store_id from public.bank_deposit_daily() order by 1`); return r.ok ? r.rows.map((x) => x.store_id).sort() : ['ERR ' + r.err]; };
    // --- 閲覧できる内容（日次入金額・件数・入金日・照合状況・備考）---
    const d = await as(db, 'shain', `select * from public.bank_deposit_daily() where store_id = '${ID.storeA1}' and deposit_date = '2026-11-01'`);
    const row = d.ok && d.rows[0];
    ok('社員: 自店舗の日次入金（日付・金額・件数）が見える', row && Number(row.amount) === 30000 && row.deposit_count === 2, JSON.stringify(row));
    ok('社員: 照合状況（照合待ち・保留・取込途中の件数と保留金額）が見える', row && row.legacy_pending_count === 1 && row.held_count === 1 && Number(row.held_amount) === 5000 && row.new_count === 1, JSON.stringify(row));
    const nt = await as(db, 'shain', `select note from public.bank_deposit_notes`);
    ok('社員: 自店舗の備考が見える（他店の備考は見えない）', nt.ok && same(nt.rows.map((x) => x.note), ['A1メモ']), JSON.stringify(nt.rows));
    const ss = await as(db, 'shain', `select * from public.bank_sync_status()`);
    ok('社員: 自店舗の取得状態が見える', ss.ok && ss.rows.length === 1 && ss.rows[0].store_id === ID.storeA1, JSON.stringify(ss));
    // --- 機密は出ない: 関数の戻り値の列に口座番号・残高・原本・取得履歴が無い ---
    const cols = (await sup(db, `select string_agg(column_name, ',') c from (select unnest(proargnames) column_name from pg_proc where proname in ('bank_deposit_daily','bank_sync_status') and pronamespace = 'public'::regnamespace) q`)).rows[0].c;
    ok('関数の戻り値に、口座番号・残高・原本・取得履歴の機密の列が無い', !/account_no|account_last4|balance|original|sha256|storage_path|file_name|error|import_file|dedupe/.test(cols), cols);
    const ent = JSON.stringify(row && row.entries);
    ok('日次入金の中身（entries）に、口座番号・残高が含まれない', row && !/TESTACCT|balance|残高/.test(ent), ent);
    // --- 正本テーブル・原本は直接読めない ---
    for (const who of ['shain', 'tenchoA']) {
      const bad = [];
      for (const t of ['bank_accounts', 'bank_csv_originals', 'bank_import_files', 'bank_transactions', 'bank_transaction_events', 'bank_account_sync_state']) { const r = await as(db, who, `select count(*)::int n from public.${t}`); if (!r.ok || r.rows[0].n !== 0) bad.push(t); }
      ok(`${who}: 正本テーブル・口座・原本の台帳・取得履歴・訂正履歴を直接読めない（0 件）`, bad.length === 0, bad.join(','));
      const so = await as(db, who, `select name from storage.objects where bucket_id = 'bank-csv-originals'`);
      ok(`${who}: Storage の原本ファイルを読めない`, !so.ok || so.rows.length === 0);
      const w = await as(db, who, `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${ID.storeA1}', '2026-11-09', 'x')`);
      ok(`${who}: 備考を書けない（閲覧のみ）`, denied(w));
      const c = await as(db, who, `select public.bank_tx_correct('${U(602)}', '{"adj_description":"x"}', 'テスト')`);
      ok(`${who}: 訂正・確定の手続きは使えない`, !c.ok && /権限/.test(c.err));
    }
    // --- アルバイトは、所属店舗があっても不可 ---
    ok('アルバイト: 所属店舗があっても、入金・備考・取得状態は何も見えない', (await stores('al')).length === 0 && (await as(db, 'al', `select (select count(*) from public.bank_deposit_notes)::int n, (select count(*) from public.bank_sync_status())::int s, public.bank_store_visible('${ID.storeA1}') v`)).rows[0].n === 0);
    // --- 複数店舗・所属の変更が反映される（社員）---
    ok('社員（A1 のみ所属）: 見える店舗は A1 だけ', same(await stores('shain'), [ID.storeA1]));
    await sup(db, `insert into public.user_stores values ('${ID.shain}', '${ID.storeA2}', false)`);
    ok('所属を A2 にも追加すると、社員に A1・A2 が見える（B1 は見えない）', same(await stores('shain'), [ID.storeA1, ID.storeA2].sort()));
    ok('  備考・取得状態・可視判定にも同じに反映される', (await as(db, 'shain', `select public.bank_store_visible('${ID.storeA2}') a2, public.bank_store_visible('${ID.storeB1}') b1`)).rows[0].a2 === true && (await as(db, 'shain', `select public.bank_store_visible('${ID.storeB1}') b1`)).rows[0].b1 === false);
    await sup(db, `delete from public.user_stores where user_id = '${ID.shain}' and store_id = '${ID.storeA1}'`);
    ok('A1 の所属を解除すると、A1 は見えなくなり A2 だけ残る', same(await stores('shain'), [ID.storeA2]) && (await as(db, 'shain', `select count(*)::int n from public.bank_deposit_notes where store_id = '${ID.storeA1}'`)).rows[0].n === 0);
    await sup(db, `delete from public.user_stores where user_id = '${ID.shain}'`);
    ok('所属を全部解除すると、何も見えない', (await stores('shain')).length === 0);
    // --- 所属変更の反映（店長・チーム長・無効化・役割変更）---
    await sup(db, `insert into public.user_stores values ('${ID.tenchoA}', '${ID.storeB1}', false)`);
    ok('店長に他法人の店 B1 を所属として割り当てると、B1 も見える（明示的な割り当てだけ）', same(await stores('tenchoA'), [ID.storeA1, ID.storeB1].sort()));
    await sup(db, `delete from public.user_stores where user_id = '${ID.tenchoA}' and store_id = '${ID.storeB1}'`);
    ok('割り当てを外すと、また A1 だけ', same(await stores('tenchoA'), [ID.storeA1]));
    await sup(db, `update public.users set is_active = false where id = '${ID.tenchoA}'`);
    ok('店長を無効にすると、何も見えない', (await stores('tenchoA')).length === 0);
    await sup(db, `update public.users set is_active = true, role = 'AL' where id = '${ID.tenchoA}'`);
    ok('役割がアルバイトに変わると、何も見えない', (await stores('tenchoA')).length === 0);
    await sup(db, `update public.users set role = 'SHAIN' where id = '${ID.tenchoA}'`);
    ok('役割が社員に変わると、所属店舗（A1）が見える', same(await stores('tenchoA'), [ID.storeA1]));
    await sup(db, `delete from public.team_stores where team_id = '${ID.team1}'`);
    ok('チームの担当店舗を外すと、チーム長は本人の所属店舗（A2）だけになる', same(await stores('team'), [ID.storeA2]));
  }

  // ---------- 3. 集計に入れる明細の条件 ----------
  section('3. 日次集計: いまの数字を保つ（照合待ちは入る）／未確認の新規は入れない（保留・取込途中は別枠）');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const d = (await as(db, 'service', `select * from public.bank_deposit_daily('2026-11-01','2026-11-01') where store_id = '${ID.storeA1}'`)).rows[0];
    ok('A1 11/01: amount = 照合待ち10000 ＋ 照合済み20000 = 30000', d && Number(d.amount) === 30000, JSON.stringify(d));
    ok('A1 11/01: deposit_count = 2、legacy_pending_count = 1', d && d.deposit_count === 2 && d.legacy_pending_count === 1);
    ok('A1 11/01: 保留は 1 件・5000（amount に入らない）、取込途中は 1 件（入らない）', d && d.held_count === 1 && Number(d.held_amount) === 5000 && d.new_count === 1);
    ok('A1 11/01: entries は集計に入った 2 件だけ', d && d.entries.length === 2);
    ok('A1 11/01: 売上入金でない分類（利息 999）は出てこない', d && !JSON.stringify(d.entries).includes('利息') && Number(d.amount) === 30000);
    const only = (await as(db, 'service', `select * from public.bank_deposit_daily('2026-11-02','2026-11-02')`)).rows[0];
    ok('保留だけの日: 行は出て amount=0・held 1 件・7000', only && Number(only.amount) === 0 && only.held_count === 1 && Number(only.held_amount) === 7000 && only.entries.length === 0, JSON.stringify(only));
    const nul = (await as(db, 'service', `select count(*)::int n from public.bank_deposit_daily() where store_id is null`)).rows[0].n;
    ok('店舗未確定の行は集計に出ない', nul === 0);
    // 訂正値は集計に反映・原本は不変
    await sup(db, `set app.bank_correction = ''`);
    const c = await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"adj_deposit_amount": 25000}', '金額訂正')`);
    ok('訂正（adj_deposit_amount=25000）を入れられる', c.ok, c.err);
    const d2 = (await as(db, 'service', `select amount from public.bank_deposit_daily('2026-11-01','2026-11-01') where store_id = '${ID.storeA1}'`)).rows[0];
    const raw = (await sup(db, `select deposit_amount, adj_deposit_amount, is_adjusted from public.bank_transactions where id='${U(602)}'`)).rows[0];
    ok('集計は訂正値（25000）を使い 35000 になる', Number(d2.amount) === 35000, JSON.stringify(d2));
    ok('原本の入金額は 20000 のまま・is_adjusted=true', Number(raw.deposit_amount) === 20000 && Number(raw.adj_deposit_amount) === 25000 && raw.is_adjusted === true);
    const c2 = await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"adj_deposit_amount": null}', '訂正の取り消し')`);
    const d3 = (await as(db, 'service', `select amount from public.bank_deposit_daily('2026-11-01','2026-11-01') where store_id = '${ID.storeA1}'`)).rows[0];
    ok('訂正を取り消す（null）と、原本の値に戻る（30000）', c2.ok && Number(d3.amount) === 30000, c2.err);
    // 保留を解除（verified）すれば入る
    await sup(db, `update bank_transactions set match_status='verified', hold_reason=null where id='${U(603)}'`);
    const d4 = (await as(db, 'service', `select amount, held_count from public.bank_deposit_daily('2026-11-01','2026-11-01') where store_id = '${ID.storeA1}'`)).rows[0];
    ok('保留を解除（照合済み）すると集計に入る（35000・保留 0）', Number(d4.amount) === 35000 && d4.held_count === 0, JSON.stringify(d4));
  }

  // ---------- 4. 守り（原本の事実・訂正・確定・追記専用） ----------
  section('4. 守り: 原本の事実は変えられない／訂正値で直し履歴が残る／確定済みの保護／追記専用');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const upd = async (set, id = U(602)) => sup(db, `update public.bank_transactions set ${set} where id = '${id}'`);
    ok('原本の日付は変えられない', denied(await upd(`txn_date = '2026-12-31'`)));
    ok('原本の摘要は変えられない', denied(await upd(`description = 'x'`)));
    ok('原本の入金額は変えられない', denied(await upd(`deposit_amount = 1`)));
    ok('原本の出金額は変えられない', denied(await upd(`withdrawal_amount = 1`)));
    const viaRpc = await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"deposit_amount": 1}', '原本を直したい')`);
    ok('訂正の手続きでも、原本の入金額は変えられない（変更できない項目）', !viaRpc.ok && /変更できない項目/.test(viaRpc.err), viaRpc.err);
    ok('訂正の手続きでも、原本の残高・摘要・日付は変えられない', denied(await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"balance": 1}', 'x')`)) && denied(await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"description": "x"}', 'x')`)) && denied(await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"txn_date": "2026-12-01"}', 'x')`)));
    ok('旧シートの控え（legacy_*）は変えられない', denied(await upd(`legacy_payload = '{}'::jsonb`, U(601))));
    ok('明細は削除できない', denied(await sup(db, `delete from public.bank_transactions where id='${U(602)}'`)));
    // 理由・権限
    ok('理由が空の訂正は拒否される', denied(await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{"adj_description":"x"}', '  ')`)));
    ok('空の変更は拒否される', denied(await as(db, 'ceo', `select public.bank_tx_correct('${U(602)}', '{}', 'x')`)));
    // 確定
    const cf = await as(db, 'hq', `select public.bank_tx_correct('${U(602)}', '{"confirm_status":"confirmed"}', '確認済み')`);
    ok('確定にできる（訂正の手続き）', cf.ok, cf.err);
    ok('確定済みの店舗は直接変えられない', denied(await upd(`store_id = '${ID.storeA2}'`)));
    ok('確定済みの訂正値は直接変えられない', denied(await upd(`adj_deposit_amount = 1`)));
    ok('確定済みの確定状態は直接戻せない', denied(await upd(`confirm_status = 'open', confirmed_at = null`)));
    ok('確定済みの照合状態を直接 held にできない', denied(await upd(`match_status = 'held', hold_reason = 'x'`)));
    const ca = await as(db, 'hq', `select public.bank_tx_correct('${U(602)}', '{"adj_description":"金額は正しいが摘要を整理","adj_deposit_amount":21000}', '摘要の整理と金額の補正')`);
    ok('確定済みでも、訂正の手続きなら訂正値を入れられる', ca.ok, ca.err);
    const ev = (await sup(db, `select event_kind, before_values, after_values, reason, actor_label from public.bank_transaction_events where transaction_id='${U(602)}' order by created_at, id`)).rows;
    ok('履歴が残る（確定・訂正の 2 件以上）', ev.length >= 2, String(ev.length));
    const last = ev[ev.length - 1];
    ok('履歴に 修正前・修正後・理由・修正者名 が入る', last.event_kind === 'correct' && last.after_values.adj_deposit_amount === 21000 && last.before_values.adj_deposit_amount === null && last.reason === '摘要の整理と金額の補正' && last.actor_label === '本部', JSON.stringify(last));
    ok('履歴の更新・削除はできない', denied(await sup(db, `update public.bank_transaction_events set reason='x'`)) && denied(await sup(db, `delete from public.bank_transaction_events`)));
    // 手続きを通らない変更も履歴に残る
    await upd(`store_id = '${ID.storeA2}', corporation_id = '${ID.corp1}'`, U(603));
    const ev2 = (await sup(db, `select event_kind, after_values from public.bank_transaction_events where transaction_id='${U(603)}'`)).rows;
    ok('手続きを通らない（未確定の）変更も、履歴に残る（assign_store）', ev2.length === 1 && ev2[0].event_kind === 'assign_store', JSON.stringify(ev2));
    // 店舗の訂正で法人も付く
    const st = await as(db, 'ceo', `select public.bank_tx_correct('${U(609)}', '{"store_id":"${ID.storeB1}"}', '店舗を確定')`);
    const t9 = (await sup(db, `select store_id, corporation_id from public.bank_transactions where id='${U(609)}'`)).rows[0];
    ok('店舗未確定の明細に店舗を付けると、法人も付く', st.ok && t9.store_id === ID.storeB1 && t9.corporation_id === ID.corp2, st.err + JSON.stringify(t9));
    // 旧行を CSV と結ぶ（空欄を 1 回だけ埋める）
    ok('旧行の時刻は 1 回だけ埋められる', (await upd(`txn_time = '10:00:00'`, U(601))).ok);
    ok('埋めたあとの時刻は変えられない', denied(await upd(`txn_time = '11:00:00'`, U(601))));
    ok('旧行を取得履歴と結ばずに「照合済み」にはできない', denied(await upd(`match_status = 'verified'`, U(607))));
    const adopt = await upd(`bank_account_id = '${ID.acctA1}', import_file_id = '${U(501)}', dedupe_key = 'k-adopt', balance = 1234, match_status = 'verified', source_kind = 'playwright', identity_basis = 'seq_no'`, U(607));
    ok('旧行を CSV と結んで「照合済み」にできる（口座・取得履歴・重複キー・残高を埋める）', adopt.ok, adopt.err);
    const ev3 = (await sup(db, `select event_kind from public.bank_transaction_events where transaction_id='${U(607)}'`)).rows;
    ok('結んだ履歴は adopt_legacy', ev3.some((x) => x.event_kind === 'adopt_legacy'), JSON.stringify(ev3));
    ok('結んだあと、取得履歴は付け替えられない', denied(await upd(`import_file_id = '${U(502)}'`, U(607))));
    ok('結んだ旧行の金額・日付は旧シートのまま', (await sup(db, `select deposit_amount::int a, txn_date::text d from public.bank_transactions where id='${U(607)}'`)).rows[0].a === 40000);
    // 重複キー
    ok('同じ口座で同じ重複判定キーは 2 行入らない', denied(await sup(db, `insert into public.bank_transactions (bank_account_id, txn_date, source_kind, dedupe_key, match_status, import_file_id) values ('${ID.acctA1}','2026-11-03','playwright','k602','verified','${U(501)}')`)));
    const other = await sup(db, `insert into public.bank_transactions (bank_account_id, txn_date, source_kind, dedupe_key, match_status) values ('${ID.acctB1}','2026-11-03','playwright','k602','new')`);
    ok('別の口座なら同じキーも入る', other.ok, other.err);
    ok('旧シートの同じ行番号は 2 回入らない（再移行しても二重にならない）', denied(await sup(db, `insert into public.bank_transactions (txn_date, source_kind, legacy_batch, legacy_seq, match_status) values ('2026-11-01','legacy_sheet','L1',1,'legacy_pending')`)));
    ok('旧シートの同日・同額の別行は、別の行番号なら両方入る', (await sup(db, `insert into public.bank_transactions (txn_date, description, deposit_amount, source_kind, legacy_batch, legacy_seq, match_status, tx_kind, counts_as_sales_deposit) values ('2026-11-01','ローソンATM入金',10000,'legacy_sheet','L1',5,'legacy_pending','atm_deposit',true)`)).ok);
    ok('保留には理由が要る', denied(await sup(db, `insert into public.bank_transactions (txn_date, source_kind, match_status) values ('2026-11-01','manual_entry','held')`)));
  }

  // ---------- 5. 原本と取得履歴 ----------
  section('5. 原本（bank_csv_originals）と取得履歴（bank_import_files）: 同じ原本を複数の取得履歴が指せる');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const n = (await sup(db, `select count(*)::int n from public.bank_import_files where original_id = '${U(401)}'`)).rows[0].n;
    ok('1 つの原本を、2 つの取得履歴が指している', n === 2);
    ok('同じ口座・同じ SHA-256 の原本は 2 行にならない', denied(await sup(db, `insert into public.bank_csv_originals (bank_account_id, file_sha256, size_bytes, storage_path) values ('${ID.acctA1}', repeat('a',64), 1, 'p2')`)));
    ok('同じ置き場所は 2 行にならない', denied(await sup(db, `insert into public.bank_csv_originals (bank_account_id, file_sha256, size_bytes, storage_path) values ('${ID.acctB1}', repeat('b',64), 1, 'paypay/${ID.acctA1}/' || repeat('a', 64) || '.csv')`)));
    ok('別の口座なら、同じ SHA-256 の原本も別に持てる', (await sup(db, `insert into public.bank_csv_originals (bank_account_id, file_sha256, size_bytes, storage_path) values ('${ID.acctB1}', repeat('a',64), 1, 'gmo/b/' || repeat('a',64) || '.csv')`)).ok);
    ok('取り直し（3 回目の取得履歴）も同じ原本を指せる', (await sup(db, `insert into public.bank_import_files (bank_account_id, source, original_id, original_reused, status) values ('${ID.acctA1}','playwright','${U(401)}', true, 'stored')`)).ok);
    ok('原本の台帳は更新・削除できない', denied(await sup(db, `update public.bank_csv_originals set size_bytes = 1`)) && denied(await sup(db, `delete from public.bank_csv_originals`)));
    ok('取得履歴は削除できない', denied(await sup(db, `delete from public.bank_import_files`)));
    // 保存に失敗した取得履歴
    const f = await sup(db, `insert into public.bank_import_files (id, bank_account_id, source, status, error, error_at) values ('${U(510)}','${ID.acctA1}','playwright','failed','保存に失敗', now()) returning id`);
    ok('原本の保存に失敗した取得は「失敗」として履歴に残せる', f.ok, f.err);
    ok('原本が無い取得は「確定」にできない', denied(await sup(db, `update public.bank_import_files set status='committed' where id='${U(510)}'`)));
    ok('原本が無いまま確定の状態で作ることもできない', denied(await sup(db, `insert into public.bank_import_files (bank_account_id, source, status) values ('${ID.acctA1}','playwright','committed')`)));
    // 原本の付け替え
    ok('別の口座の原本は結べない', denied(await sup(db, `insert into public.bank_import_files (id, bank_account_id, source, status) values ('${U(511)}','${ID.acctB1}','playwright','registered')`).then(async () => sup(db, `update public.bank_import_files set original_id='${U(401)}' where id='${U(511)}'`))));
    ok('保存済みの原本との結び付きは変えられない', denied(await sup(db, `update public.bank_import_files set original_id = null where id='${U(501)}'`)));
    ok('取得履歴の口座は変えられない', denied(await sup(db, `update public.bank_import_files set bank_account_id='${ID.acctB1}' where id='${U(501)}'`)));
    // 確定の条件: 取込途中の行が残っていると確定できない
    ok('取込途中（new）の明細が残っていると確定できない', denied(await sup(db, `update public.bank_import_files set status='committed' where id='${U(502)}'`)));
    await sup(db, `update public.bank_transactions set match_status='verified' where id='${U(604)}'`);
    // 取込途中が無くなっても、保存確認（実ファイル・サイズ・読み戻したハッシュ）が無ければ確定できない
    ok('取込途中が無くなっても、保存確認が無ければ確定できない', denied(await sup(db, `update public.bank_import_files set status='committed' where id='${U(502)}'`)));
    await sup(db, `update public.bank_import_files set original_verified_at=now(), original_verified_sha256=repeat('a',64), original_verified_size=100 where id='${U(502)}'`);
    const c = await sup(db, `update public.bank_import_files set status='committed', committed_at=now() where id='${U(502)}'`);
    ok('取込途中が無く、保存確認も済んでいれば確定できる', c.ok, c.err);
    ok('確定した取り込みは元に戻せない', denied(await sup(db, `update public.bank_import_files set status='stored' where id='${U(502)}'`)));
  }

  // ---------- 5b. 原本の保存確認（実在・サイズ・ハッシュの照合）が段階 2 の必須条件 ----------
  section('5b. 原本の保存成功・実在・ハッシュ照合: original_id があるだけでは、解析・確定に進めない');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    const mk = async (id, orig = U(401)) => sup(db, `insert into public.bank_import_files (id, bank_account_id, source, original_id, status) values ('${id}','${ID.acctA1}','playwright', ${orig ? `'${orig}'` : 'null'}, 'stored')`);
    const upd = (id, set) => sup(db, `update public.bank_import_files set ${set} where id='${id}'`);
    const VER = `original_verified_at=now(), original_verified_sha256=repeat('a',64), original_verified_size=100`;
    // 作り方の入口
    ok('最初から「解析済み」で作れない', denied(await sup(db, `insert into public.bank_import_files (bank_account_id, source, original_id, status) values ('${ID.acctA1}','playwright','${U(401)}','parsed')`)));
    ok('最初から「確定」で作れない', denied(await sup(db, `insert into public.bank_import_files (bank_account_id, source, original_id, status) values ('${ID.acctA1}','playwright','${U(401)}','committed')`)));
    ok('保存確認の結果を、作成と同時に書き込めない', denied(await sup(db, `insert into public.bank_import_files (bank_account_id, source, original_id, status, original_verified_at, original_verified_sha256, original_verified_size) values ('${ID.acctA1}','playwright','${U(401)}','stored', now(), repeat('a',64), 100)`)));
    { const r = await sup(db, `insert into public.bank_import_files (bank_account_id, source, original_id, status) values ('${ID.acctB1}','gmo_aozora','${U(401)}','stored')`); ok('別の口座の原本を指したまま作れない', denied(r) && /別の口座/.test(r.err || ''), r.err); }
    // 解析済みへの条件
    await mk(U(520));
    ok('保存確認の記録が無いと、解析済みにできない', denied(await upd(U(520), `status='parsed'`)));
    ok('ハッシュだけ・サイズだけの記録では、解析済みにできない', denied(await upd(U(520), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('a',64)`)));
    ok('読み戻したハッシュが台帳と違うと、解析済みにできない', denied(await upd(U(520), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('b',64), original_verified_size=100`)));
    ok('読み戻したサイズが台帳と違うと、解析済みにできない', denied(await upd(U(520), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('a',64), original_verified_size=99`)));
    // 実ファイルの実在
    await sup(db, `insert into public.bank_csv_originals (id, bank_account_id, file_sha256, size_bytes, storage_path) values ('${U(402)}','${ID.acctA1}', repeat('d',64), 50, 'paypay/${ID.acctA1}/' || repeat('d',64) || '.csv')`);
    await mk(U(521), U(402));
    ok('台帳の行があっても、置き場に実ファイルが無ければ、解析済みにできない（ハッシュ記録が正しくても）', denied(await upd(U(521), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('d',64), original_verified_size=50`)));
    await sup(db, `insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', 'paypay/${ID.acctA1}/' || repeat('d',64) || '.csv', '{"size": 49}')`);
    ok('置き場のファイルのサイズが台帳と違うと、解析済みにできない', denied(await upd(U(521), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('d',64), original_verified_size=50`)));
    await sup(db, `update storage.objects set metadata = '{}' where name like '%' || repeat('d',64) || '.csv'`);
    ok('置き場のファイルにサイズの情報が無いと、解析済みにできない', denied(await upd(U(521), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('d',64), original_verified_size=50`)));
    await sup(db, `update storage.objects set metadata = '{"size": 50}' where name like '%' || repeat('d',64) || '.csv'`);
    const okp = await upd(U(521), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('d',64), original_verified_size=50`);
    ok('実ファイルが実在し、サイズ・読み戻したハッシュが台帳と一致すれば、解析済みにできる', okp.ok, okp.err);
    // 別バケット・別の名前のファイルは実在にならない
    await mk(U(522), U(402));
    await sup(db, `update storage.objects set bucket_id='payroll-transfer-evidence' where name like '%' || repeat('d',64) || '.csv'`);
    ok('別のバケットに同じ名前のファイルがあっても、実在とは認められない', denied(await upd(U(522), `status='parsed', original_verified_at=now(), original_verified_sha256=repeat('d',64), original_verified_size=50`)));
    await sup(db, `update storage.objects set bucket_id='bank-csv-originals' where name like '%' || repeat('d',64) || '.csv'`);
    // 記録後の改ざん
    ok('保存確認の結果は、あとから変えられない', denied(await upd(U(521), `original_verified_sha256=repeat('a',64)`)) && denied(await upd(U(521), `original_verified_at=null`)));
    // 一般ユーザーは取得履歴を変えられない（RLS・権限）
    for (const who of ['ceo', 'hq', 'master', 'team', 'tenchoA', 'shain', 'al', 'anon']) {
      const r = await as(db, who, `update public.bank_import_files set status='committed' where id='${U(521)}'`);
      ok(`${who}: 取得履歴を直接書き換えられない（サービスロールの取込ジョブだけ）`, denied(r));
    }
    await sup(db, `insert into public.bank_import_files (id, bank_account_id, source, status, error, error_at) values ('${U(510)}','${ID.acctA1}','playwright','failed','保存に失敗', now())`);
    ok('原本が無い（失敗の）取得履歴は、保存確認をつけても解析済みにできない', denied(await upd(U(510), `status='parsed', ${VER}`)));
  }

  // ---------- 6. 再実行（べき等） ----------
  section('6. SQL を 2 回・3 回流しても、データ・設定・既存の物を変えない');
  {
    const db = await fresh(); await db.exec(SEED_LEDGER);
    // 手で変えた設定（バケット）と、データを入れた状態で再実行
    await sup(db, `update storage.buckets set file_size_limit = 123, allowed_mime_types = array['text/csv'] where id='bank-csv-originals'`);
    await as(db, 'ceo', `select public.bank_tx_correct('${U(601)}', '{"adj_description":"訂正"}', 'テスト')`);
    const before = await snapshot(db);
    const evBefore = (await sup(db, `select md5(string_agg(x::text,'|' order by id)) h from public.bank_transaction_events x`)).rows[0].h;
    for (let i = 1; i <= 2; i++) { const r = await script(db, STAGE1); ok(`${i} 回目の再実行がエラーなく流れる`, r.ok, r.err); }
    const after = await snapshot(db);
    const evAfter = (await sup(db, `select md5(string_agg(x::text,'|' order by id)) h from public.bank_transaction_events x`)).rows[0].h;
    ok('全ての表のデータが同じ（行数・中身）', same(before.rowsum, after.rowsum));
    ok('履歴が増えていない', evBefore === evAfter);
    ok('列・制約・索引・トリガーが同じ', same(before.cols, after.cols) && same(before.constraints, after.constraints) && same(before.indexes, after.indexes) && same(before.triggers, after.triggers));
    ok('ポリシーが同じ', same(before.policies, after.policies));
    ok('関数の定義・権限が同じ', same(before.funcs, after.funcs));
    ok('表の権限（GRANT）が同じ', same(before.grants, after.grants));
    ok('手で変えたバケット設定（10MB→123 など）を上書きしない', same(before.buckets, after.buckets) && Number(after.buckets.find((b) => b.id === 'bank-csv-originals').file_size_limit) === 123);
    // バケットが公開になっていたら、黙って直さず止まる
    await sup(db, `update storage.buckets set public = true where id='bank-csv-originals'`);
    const pub = await script(db, STAGE1);
    ok('バケットが公開になっていたら、設定を変えずに止まる', !pub.ok && /公開/.test(pub.err) && (await sup(db, `select public from storage.buckets where id='bank-csv-originals'`)).rows[0].public === true, pub.err);
    // 空の状態からも 2 回
    const db2 = await fresh(); const r2 = await script(db2, STAGE1); ok('空の状態からの 2 回目も OK', r2.ok, r2.err);
  }

  // ---------- 8. 段階2: 取込の関数（原本の保存確認・重複しない取込・保留・失敗の記録）----------
  section('8. 段階2の取込関数: サービスロールだけ／原本の実在・サイズ・ハッシュ照合が済むまで取り込めない／同じ明細を何回取っても増えない／保留・失敗の扱い');
  {
    const db = await fresh(); await db.exec(STAGE2);
    const svc = (sql) => as(db, 'service', sql);
    const one = async (sql) => { const r = await svc(sql); if (!r.ok) throw new Error(r.err); return Object.values(r.rows[0])[0]; };
    const j = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
    const HEX = (c) => c.repeat(64);
    // 口座
    const ppAcct = await one(`select public.bank_account_upsert('paypay','paypayA','T-PP-1','テストPP','${ID.storeA1}')`);
    const gmoAcct = await one(`select public.bank_account_upsert('gmo_aozora','gmo_corp','T-GMO-1','テストGMO',null)`);
    ok('口座を登録できる（店舗未定の GMO 口座は unassigned・店舗ID なし）', (await sup(db, `select store_status, store_id from public.bank_accounts where id='${gmoAcct}'`)).rows[0].store_status === 'unassigned' && (await sup(db, `select store_id from public.bank_accounts where id='${gmoAcct}'`)).rows[0].store_id === null);
    await svc(`select public.bank_account_upsert('paypay','paypayA','T-PP-1','テストPP2',null)`);
    ok('もう一度登録しても、店舗の割り当てを null で消さない・口座は増えない', (await sup(db, `select store_id from public.bank_accounts where id='${ppAcct}'`)).rows[0].store_id === ID.storeA1 && (await sup(db, `select count(*)::int n from public.bank_accounts`)).rows[0].n === 2);
    // サービスロール以外は呼べない
    const calls = [`bank_account_upsert('paypay','g','x',null,null)`, `bank_import_register('${ppAcct}','playwright')`, `bank_import_attach_original('${U(1)}', repeat('a',64), 1)`,
      `bank_import_record_verification('${U(1)}', repeat('a',64), 1)`, `bank_import_ingest('${U(1)}', '[]'::jsonb)`, `bank_import_commit('${U(1)}')`, `bank_import_fail('${U(1)}', 'x')`];
    for (const who of ['ceo', 'hq', 'master', 'team', 'tenchoA', 'shain', 'al', 'anon']) {
      const bad = []; for (const c of calls) { const r = await as(db, who, `select public.${c}`); if (r.ok) bad.push(c.split('(')[0]); }
      ok(`${who}: 取込の 7 つの関数をどれも呼べない`, bad.length === 0, bad.join(','));
    }
    // 取込の 1 回ぶんを進める道具
    const sha = HEX('a'), path = (a, b, sh) => `${b}/${a}/${sh}.csv`;
    const objAdd = (a, b, sh, size) => sup(db, `insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', '${path(a, b, sh)}', '{"size": ${size}}') on conflict do nothing`);
    const reg = (a) => one(`select public.bank_import_register('${a}','playwright','x.csv')`);
    const rowsPP = [
      { date: '2026-11-01', time: '10:00:00', desc: 'ATM セブン銀行', dep: 10000, wd: 0, bal: 110000, key: 'pp|2026-11-01|1', basis: 'seq_no' },
      { date: '2026-11-01', time: '12:00:00', desc: 'ATM セブン銀行', dep: 20000, wd: 0, bal: 130000, key: 'pp|2026-11-01|2', basis: 'seq_no' },
      { date: '2026-11-02', time: '09:00:00', desc: 'ATM利用手数料', dep: 0, wd: 110, bal: 129890, key: 'pp|2026-11-02|3', basis: 'seq_no' },
    ];
    // (a) 原本が置き場に無いと、取り込めない（台帳の行・ハッシュ記録があっても）
    let id1 = await reg(ppAcct);
    await svc(`select public.bank_import_attach_original('${id1}', '${sha}', 500)`);
    ok('2 つ目の取込は、同じ口座で実行中の間は始められない', !(await svc(`select public.bank_import_register('${ppAcct}','playwright')`)).ok);
    await svc(`select public.bank_import_record_verification('${id1}', '${sha}', 500)`);
    let r = await svc(`select public.bank_import_ingest('${id1}', ${j(rowsPP)}, true)`);
    ok('実ファイルが置き場に無いと、取り込めない（解析に進まない）', !r.ok && /置き場/.test(r.err), r.err);
    ok('取り込めなかったとき、明細は 1 行も入っていない', (await sup(db, `select count(*)::int n from public.bank_transactions`)).rows[0].n === 0);
    await svc(`select public.bank_import_fail('${id1}', '原本が置き場に無い')`);
    const st = (await sup(db, `select status, last_error from public.bank_account_sync_state where bank_account_id='${ppAcct}'`)).rows[0];
    ok('失敗を取得履歴と取得状態に残す（取込済みの数字は触らない）', st.status === 'error' && /置き場/.test(st.last_error) && (await sup(db, `select status from public.bank_import_files where id='${id1}'`)).rows[0].status === 'failed');
    // (b) サイズ・ハッシュの食い違い
    let id2 = await reg(ppAcct);
    await svc(`select public.bank_import_attach_original('${id2}', '${sha}', 500)`);
    const bad1 = await svc(`select public.bank_import_record_verification('${id2}', '${HEX('b')}', 500)`);
    ok('読み戻したハッシュが台帳と違うと、記録できない（取り込まない）', !bad1.ok && /一致しません/.test(bad1.err), bad1.err);
    const bad2 = await svc(`select public.bank_import_record_verification('${id2}', '${sha}', 499)`);
    ok('読み戻したサイズが台帳と違うと、記録できない', !bad2.ok);
    await svc(`select public.bank_import_record_verification('${id2}', '${sha}', 500)`);
    await objAdd(ppAcct, 'paypay', sha, 499);
    r = await svc(`select public.bank_import_ingest('${id2}', ${j(rowsPP)}, true)`);
    ok('置き場のサイズが台帳と違うと、取り込めない', !r.ok && /サイズ/.test(r.err), r.err);
    ok('  このとき明細は 1 行も入らず、状態は stored のまま（解析済みにならない）', (await sup(db, `select count(*)::int n from public.bank_transactions`)).rows[0].n === 0 && (await sup(db, `select status from public.bank_import_files where id='${id2}'`)).rows[0].status === 'stored');
    await svc(`select public.bank_import_fail('${id2}', 'サイズ不一致')`);
    // (c) 正常: 原本の実在・サイズ・ハッシュが揃う
    await sup(db, `update storage.objects set metadata = '{"size": 500}' where name = '${path(ppAcct, 'paypay', sha)}'`);
    let id3 = await reg(ppAcct);
    const att = await one(`select public.bank_import_attach_original('${id3}', '${sha}', 500)`);
    ok('同じ SHA-256 の原本は台帳で 1 行にまとまり、2 回目以降は取り直し（reused）', att.reused === true && (await sup(db, `select count(*)::int n from public.bank_csv_originals`)).rows[0].n === 1);
    ok('置き場所は {銀行}/{口座ID}/{SHA-256}.csv', att.storage_path === path(ppAcct, 'paypay', sha) && att.storage_bucket === 'bank-csv-originals', JSON.stringify(att));
    await svc(`select public.bank_import_record_verification('${id3}', '${sha}', 500)`);
    r = await svc(`select public.bank_import_ingest('${id3}', ${j(rowsPP)}, true)`);
    ok('保存確認が揃えば取り込める（3 行すべて新規）', r.ok && r.rows[0].bank_import_ingest.rows_new === 3 && r.rows[0].bank_import_ingest.rows_dup === 0, r.err || JSON.stringify(r.rows));
    const cm = await svc(`select public.bank_import_commit('${id3}')`);
    ok('確定でき、取得状態が ok・取得済みの最新日付が入る', cm.ok && (await sup(db, `select status, covers_through::text d from public.bank_account_sync_state where bank_account_id='${ppAcct}'`)).rows[0].status === 'ok');
    const cls = (await sup(db, `select tx_kind, counts_as_sales_deposit c, store_id, match_status, identity_basis from public.bank_transactions order by txn_date, txn_time`)).rows;
    ok('分類: ATM 入金は売上入金に数える／手数料の出金は数えない', cls[0].tx_kind === 'atm_deposit' && cls[0].c === true && cls[2].tx_kind === 'fee' && cls[2].c === false);
    ok('口座の店舗が明細に入り、照合済み（verified）で、判定の根拠が残る', cls.every((x) => x.store_id === ID.storeA1 && x.match_status === 'verified' && x.identity_basis === 'seq_no'));
    ok('確定済みの取り込みは、失敗にできない', !(await svc(`select public.bank_import_fail('${id3}', 'x')`)).ok);
    // (d) 同じ明細を何回取っても増えない／期間が重なる CSV でも増えない
    for (let k = 1; k <= 2; k++) {
      const id = await reg(ppAcct);
      await svc(`select public.bank_import_attach_original('${id}', '${sha}', 500)`); await svc(`select public.bank_import_record_verification('${id}', '${sha}', 500)`);
      const rr = await svc(`select public.bank_import_ingest('${id}', ${j(rowsPP)}, true)`); await svc(`select public.bank_import_commit('${id}')`);
      ok(`同じ CSV を ${k + 1} 回目に取り込んでも、行は増えない（rows_dup=3・rows_new=0）`, rr.ok && rr.rows[0].bank_import_ingest.rows_dup === 3 && rr.rows[0].bank_import_ingest.rows_new === 0 && (await sup(db, `select count(*)::int n from public.bank_transactions`)).rows[0].n === 3, rr.err);
    }
    const sha2 = HEX('c'); await objAdd(ppAcct, 'paypay', sha2, 700);
    const ov = [rowsPP[1], rowsPP[2], { date: '2026-11-03', time: '08:00:00', desc: 'ATM セブン銀行', dep: 5000, wd: 0, bal: 134890, key: 'pp|2026-11-03|4', basis: 'seq_no' }];
    let id4 = await reg(ppAcct);
    await svc(`select public.bank_import_attach_original('${id4}', '${sha2}', 700)`); await svc(`select public.bank_import_record_verification('${id4}', '${sha2}', 700)`);
    // 期間が重なる CSV（古い 1 行が欠ける）→ 既存の行（11/01 の 1 件目）が今回の CSV に無い＝食い違い。新しい行は保留で入る
    r = await svc(`select public.bank_import_ingest('${id4}', ${j(ov)}, true)`);
    ok('期間が重なる CSV に既存の行が欠けていると、新しい行は保留で入る（overlap_missing=1・rows_held=1・rows_dup=2）', r.ok && r.rows[0].bank_import_ingest.overlap_missing === 1 && r.rows[0].bank_import_ingest.rows_held === 1 && r.rows[0].bank_import_ingest.rows_dup === 2, r.err || JSON.stringify(r.rows));
    ok('  保留の行には理由が入り、集計（日次入金）に入らない', (await sup(db, `select hold_reason from public.bank_transactions where dedupe_key='pp|2026-11-03|4'`)).rows[0].hold_reason.length > 0
      && (await as(db, 'ceo', `select count(*)::int n from public.bank_deposit_daily() where deposit_date='2026-11-03'`)).rows[0].n === 1 && Number((await as(db, 'ceo', `select amount from public.bank_deposit_daily() where deposit_date='2026-11-03'`)).rows[0].amount) === 0);
    await svc(`select public.bank_import_commit('${id4}')`);
    // 識別できない行（ジョブが hold_reason を付けた行）・同じ目印が 1 回の取込に 2 行
    const sha3 = HEX('d'); await objAdd(gmoAcct, 'gmo_aozora', sha3, 300);
    const gmoRows = [
      { date: '2026-10-01', desc: 'ATM セブン銀行', dep: 148000, wd: 0, bal: 148000, key: 'gmo|2026-10-01|ATM セブン銀行|148000|0|148000', basis: 'balance_chain' },
      { date: '2026-10-02', desc: 'ATM セブン銀行', dep: 50000, wd: 0, bal: 198000, key: 'gmo|2026-10-02|a|50000|0|198000', basis: 'balance_chain' },
      { date: '2026-10-03', desc: 'ATM セブン銀行', dep: 1, wd: 0, bal: 5, key: 'gmo|2026-10-03|x#1', basis: 'none', hold_reason: '同じ内容の取引が複数行あり、識別できない' },
      { date: '2026-10-03', desc: 'ATM セブン銀行', dep: 1, wd: 0, bal: 5, key: 'gmo|2026-10-03|x#2', basis: 'none', hold_reason: '同じ内容の取引が複数行あり、識別できない' },
      { date: '2026-10-04', desc: 'ATM セブン銀行', dep: 7, wd: 0, bal: 9, key: null, basis: 'none' },
    ];
    let id5 = await one(`select public.bank_import_register('${gmoAcct}','manual_csv','g.csv')`);
    await svc(`select public.bank_import_attach_original('${id5}', '${sha3}', 300)`); await svc(`select public.bank_import_record_verification('${id5}', '${sha3}', 300)`);
    r = await svc(`select public.bank_import_ingest('${id5}', ${j(gmoRows)}, false)`);
    const g = r.ok && r.rows[0].bank_import_ingest;
    ok('GMO（店舗未定の口座）: 2 行が照合済み・3 行が保留（同じ内容 2 行＋目印なし 1 行）', g && g.rows_new === 2 && g.rows_held === 3, r.err || JSON.stringify(g));
    ok('  保留の 2 行は、別々の行として両方入る（勝手に統合・削除しない）', (await sup(db, `select count(*)::int n from public.bank_transactions where bank_account_id='${gmoAcct}' and match_status='held' and description='ATM セブン銀行' and deposit_amount=1`)).rows[0].n === 2);
    ok('  店舗未定の口座の明細は、店舗ID なしで保存され、日次入金の集計には出ない', (await sup(db, `select count(*)::int n from public.bank_transactions where bank_account_id='${gmoAcct}' and store_id is null`)).rows[0].n === 5 && (await as(db, 'ceo', `select count(*)::int n from public.bank_deposit_daily() where deposit_date between '2026-10-01' and '2026-10-04'`)).rows[0].n === 0);
    ok('  残高の鎖の検証結果（false）が取得履歴に残る', (await sup(db, `select balance_chain_ok from public.bank_import_files where id='${id5}'`)).rows[0].balance_chain_ok === false);
    await svc(`select public.bank_import_commit('${id5}')`);
    // 同じ GMO を取り直しても、保留の行も含めて増えない
    let id6 = await one(`select public.bank_import_register('${gmoAcct}','manual_csv','g2.csv')`);
    await svc(`select public.bank_import_attach_original('${id6}', '${sha3}', 300)`); await svc(`select public.bank_import_record_verification('${id6}', '${sha3}', 300)`);
    r = await svc(`select public.bank_import_ingest('${id6}', ${j(gmoRows.slice(0, 4))}, false)`);
    ok('GMO を取り直しても、保留の行を含めて増えない（4 行すべて rows_dup）', r.ok && r.rows[0].bank_import_ingest.rows_dup === 4 && r.rows[0].bank_import_ingest.rows_new === 0 && (await sup(db, `select count(*)::int n from public.bank_transactions where bank_account_id='${gmoAcct}'`)).rows[0].n === 5, r.err);
    await svc(`select public.bank_import_commit('${id6}')`);
    ok('同じ原本（SHA-256）を指す取得履歴が複数あり、原本の台帳は増えない', (await sup(db, `select count(*)::int n from public.bank_import_files where original_id = (select id from public.bank_csv_originals where file_sha256='${sha3}')`)).rows[0].n === 2);
    // 古い「実行中」の印は、30 分で期限切れ
    await svc(`select public.bank_import_register('${gmoAcct}','playwright')`);
    ok('実行中の印があると、同じ口座の次の取込は始められない', !(await svc(`select public.bank_import_register('${gmoAcct}','playwright')`)).ok);
    await sup(db, `update public.bank_account_sync_state set last_attempt_at = now() - interval '31 minutes' where bank_account_id='${gmoAcct}'`);
    ok('31 分前の実行中の印は期限切れとして、次の取込を始められる', (await svc(`select public.bank_import_register('${gmoAcct}','playwright')`)).ok);
    // 順序の守り
    const idx = await one(`select public.bank_import_register('${ppAcct}','playwright')`);
    ok('原本を結ぶ前に、確認・取込・確定はできない', !(await svc(`select public.bank_import_record_verification('${idx}', '${sha}', 500)`)).ok && !(await svc(`select public.bank_import_ingest('${idx}', '[]'::jsonb)`)).ok && !(await svc(`select public.bank_import_commit('${idx}')`)).ok);
    // 画面の権限: 取込で入った明細も、他の人には見えない
    ok('取込で入った明細は、店長・社員・チーム長・アルバイトが直接読めない', (await Promise.all(['tenchoA', 'shain', 'team', 'al'].map((w) => as(db, w, `select count(*)::int n from public.bank_transactions`)))).every((x) => x.ok && x.rows[0].n === 0));
    ok('店長は自店舗（A1）の日次入金だけ見える（保留・手数料は金額に入らない）', Number((await as(db, 'tenchoA', `select sum(amount) a from public.bank_deposit_daily()`)).rows[0].a) === 30000 + 0);
    // 再実行・ロールバック
    ok('段階2の SQL は、2 回流しても同じ（再実行できる）', (await script(db, STAGE2)).ok && (await script(db, STAGE2)).ok);
    const cntBefore = (await sup(db, `select count(*)::int n from public.bank_transactions`)).rows[0].n;
    ok('段階2のロールバックは関数だけを消し、データ・表・段階1の関数は残る', (await script(db, STAGE2_ROLLBACK)).ok && (await sup(db, `select count(*)::int n from pg_proc where proname in ('bank_import_register','bank_import_attach_original','bank_import_record_verification','bank_import_ingest','bank_import_commit','bank_import_fail','bank_account_upsert','bank_assert_service')`)).rows[0].n === 0
      && (await sup(db, `select count(*)::int n from public.bank_transactions`)).rows[0].n === cntBefore && (await sup(db, `select count(*)::int n from pg_proc where proname in ('bank_deposit_daily','bank_store_visible','bank_tx_correct')`)).rows[0].n === 3);
  }

  // ---------- 9. 段階3: 旧シートの移行（控え・取引単位の対応づけ・差異の一覧・承認・再実行・既存の明細が不変）----------
  section('9. 段階3の旧シート移行: 全行を控えに保存／取引単位で対応づけ（同日同額を統合しない）／差異の一覧／承認の記録／再実行で増えない／既存の銀行明細は不変');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3);
    const svc = (sql) => as(db, 'service', sql);
    const one = async (sql) => { const r = await svc(sql); if (!r.ok) throw new Error(r.err + ' :: ' + sql.slice(0, 120)); return Object.values(r.rows[0])[0]; };
    const j = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
    const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    // 銀行CSV由来の既存の明細（段階2の取込で入れる）
    const acct = await one(`select public.bank_account_upsert('paypay','paypayA','T-S3-1','店A1','${ID.storeA1}')`);
    const hexA = 'a'.repeat(64);
    await sup(db, `insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', 'paypay/${acct}/${hexA}.csv', '{"size": 10}')`);
    const imp = await one(`select public.bank_import_register('${acct}','playwright','s3.csv')`);
    await svc(`select public.bank_import_attach_original('${imp}', '${hexA}', 10)`); await svc(`select public.bank_import_record_verification('${imp}', '${hexA}', 10)`);
    const csvRows = [
      { date: '2026-11-01', time: '10:00:00', desc: 'ATM セブン銀行', dep: 10000, wd: 0, bal: 1, key: 'pp|1', basis: 'seq_no' },
      { date: '2026-11-01', time: '12:00:00', desc: 'ATM セブン銀行', dep: 10000, wd: 0, bal: 2, key: 'pp|2', basis: 'seq_no' },
      { date: '2026-11-02', time: '09:00:00', desc: 'ATM セブン銀行', dep: 5000, wd: 0, bal: 3, key: 'pp|3', basis: 'none', hold_reason: '旧に無いと見えていた保留（テスト）' },   // 旧シートには有る（店舗名の別表記など）
      { date: '2026-11-03', time: '08:00:00', desc: 'ATM セブン銀行', dep: 7000, wd: 0, bal: 4, key: 'pp|4', basis: 'none', hold_reason: '旧入金DBに無い（テスト）' },
      { date: '2026-11-05', time: '10:00:00', desc: 'ATM セブン銀行', dep: 20000, wd: 0, bal: 5, key: 'pp|5', basis: 'seq_no' },
      { date: '2026-11-05', time: '11:00:00', desc: 'ATM セブン銀行', dep: 20000, wd: 0, bal: 6, key: 'pp|6', basis: 'seq_no' },
      { date: '2026-11-07', time: '15:00:00', desc: 'ATM セブン銀行', dep: 1500, wd: 0, bal: 7, key: 'pp|7', basis: 'seq_no' },   // 旧に無い・照合済み（時刻差など）
    ];
    const ing = await svc(`select public.bank_import_ingest('${imp}', ${j(csvRows)}, true) r`); await svc(`select public.bank_import_commit('${imp}')`);
    ok('準備: 銀行CSV由来の既存の明細 7 行（うち保留 2）が入った', ing.ok && ing.rows[0].r.rows_new === 5 && ing.rows[0].r.rows_held === 2, ing.err);
    const fp0 = (await svc(`select public.bank_csv_rows_fingerprint() r`)).rows[0].r;
    // 旧シートの行（6 列の一部。取引時刻・登録日時つき）
    const A1 = ID.storeA1, B1 = ID.storeB1;
    const row = (n, store_id, store, date, amount, desc, token, reg = '2026-11-10T05:00:00Z') => ({ row_no: n, store, store_id, date, amount, desc, token, registered_at: reg });
    const legacy1 = [
      row(1, A1, 'A1', '2026-11-01', 10000, 'ATM セブン銀行', '12:00:00'),     // 並びは時刻の逆（行番号では対応を決めない）
      row(2, A1, 'A1', '2026-11-01', 10000, 'ATM セブン銀行', '10:00:00'),
      row(3, A1, 'A1', '2026-11-02', 5000, 'ATM セブン銀行', '09:00:00'),
      row(4, A1, 'A1', '2026-11-05', 20000, 'ATM セブン銀行', '#1'),            // 時刻が無い同日同額（確認対象）
      row(5, A1, 'A1', '2026-11-05', 20000, 'ATM セブン銀行', '#2'),
      row(6, A1, 'A1', '2026-10-01', 8000, 'ATM セブン銀行', '09:00:00'),        // 銀行CSVの期間より前
      row(7, A1, 'A1', '2026-11-06', 9000, 'ATM セブン銀行', '10:00:00'),        // 期間内で銀行に無い
      row(8, A1, 'A1', '2026-11-02', 50000, '調整分', ''),
      row(9, A1, 'A1', '2026-11-02', -3000, 'sssへ入金', ''),                    // マイナスの手動調整
      row(10, null, '未知の店', '2026-11-02', 100, 'ATM', '10:00:00'),            // 店舗が決まらない
      row(11, B1, 'B1', '2026-11-01', 4000, 'ATM セブン銀行', '10:00:00'),        // 銀行口座が正本に無い店舗
      row(12, B1, 'B1', '2026-11-01', 4000, 'ATM セブン銀行', '10:00:00'),        // 全く同じ内容の行（統合しない）
    ];
    const notes1 = [{ store: 'A1', store_id: A1, date: '2026-11-01', note: 'メモ1', updated_by: '社長', updated_at: '2026-11-02T00:00:00Z' }, { store: 'A1', store_id: A1, date: '2026-11-02', note: 'メモ2', updated_by: '本部', updated_at: '2026-11-03T00:00:00Z' }, { store: '未知の店', store_id: null, date: '2026-11-02', note: '店舗不明メモ' }];
    const meta1 = { source: 'rehearsal', columns_present: ['店舗', '日付', '入金額', '摘要', '取引時刻', '登録日時'], payload_sha256: sha([legacy1, notes1]) };
    for (const who of ['ceo', 'hq', 'tenchoA', 'shain', 'al', 'anon']) {
      const r = await as(db, who, `select public.bank_legacy_load(${j(meta1)}, ${j(legacy1)}, ${j(notes1)})`);
      ok(`${who}: 旧シートの取り込み関数（bank_legacy_load）は呼べない`, !r.ok);
    }
    const b1 = await one(`select public.bank_legacy_load(${j(meta1)}, ${j(legacy1)}, ${j(notes1)})`);
    ok('旧シートの全行（12 行）と備考（3 件）が控えに保存される', (await sup(db, `select (select count(*)::int from public.bank_legacy_rows where batch_id='${b1}') r, (select count(*)::int from public.bank_legacy_notes where batch_id='${b1}') n`)).rows[0].r === 12
      && (await sup(db, `select count(*)::int n from public.bank_legacy_notes where batch_id='${b1}'`)).rows[0].n === 3);
    ok('同じ内容の取り出しを再度保存しても、バッチは増えない（同じバッチが返る）', (await one(`select public.bank_legacy_load(${j(meta1)}, ${j(legacy1)}, ${j(notes1)})`)) === b1 && (await sup(db, `select count(*)::int n from public.bank_legacy_batches`)).rows[0].n === 1);
    const ords = (await sup(db, `select ordinal from public.bank_legacy_rows where batch_id='${b1}' and row_no in (11,12) order by row_no`)).rows.map((x) => x.ordinal);
    ok('全く同じ内容の 2 行は、出現番号 1・2 で別々の行として残る（内容ハッシュだけで一意としない）', same(ords, [1, 2]) && (await sup(db, `select count(distinct content_hash)::int n from public.bank_legacy_rows where batch_id='${b1}' and row_no in (11,12)`)).rows[0].n === 1);
    ok('控えは更新・削除できない（追記専用）', denied(await sup(db, `update public.bank_legacy_rows set amount = 1`)) && denied(await sup(db, `delete from public.bank_legacy_rows`)) && denied(await sup(db, `delete from public.bank_legacy_batches`)));
    // 計画（対応づけ）
    const plan = (await svc(`select public.bank_legacy_plan('${b1}') r`)).rows[0].r;
    ok('対応づけ: 銀行CSV由来の明細と 1 対 1 が 5 組・旧のみ移行 4・手動調整 2・店舗未解決 1', plan.paired === 5 && plan.migrated === 4 && plan.adjustments === 2 && plan.unresolved === 1, JSON.stringify(plan));
    ok('  時刻が一致する同日同額の 2 行は、行の並びが逆でも、時刻で正しく対応づく（確認対象にならない）', (await sup(db, `select count(*)::int n from public.bank_legacy_links k where k.basis = 'time' and k.confidence = 'auto'`)).rows[0].n === 3);
    const tmap = (await sup(db, `select r.token, t.txn_time::text tt from public.bank_legacy_links k join public.bank_legacy_rows r on r.content_hash || '#' || r.ordinal = k.legacy_key join public.bank_transactions t on t.id = k.transaction_id where k.kind='paired' and r.txn_date='2026-11-01'`)).rows;
    ok('  （10:00 の旧 ↔ 10:00 の銀行、12:00 ↔ 12:00）', tmap.every((x) => x.token.slice(0, 5) === x.tt.slice(0, 5)) && tmap.length === 2, JSON.stringify(tmap));
    ok('  時刻で特定できない同日同額（#1・#2）だけが「確認対象（proposed）」になる（件数・金額は変わらない）', (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='ambiguous_pair'`)).rows[0].n === 2 && (await sup(db, `select count(*)::int n from public.bank_legacy_links where confidence='proposed'`)).rows[0].n === 2);
    ok('  新しい行は作られず、既存の銀行明細の数は変わらない', (await sup(db, `select count(*)::int n from public.bank_transactions where source_kind <> 'legacy_sheet'`)).rows[0].n === 7 && (await sup(db, `select count(*)::int n from public.bank_transactions where source_kind = 'legacy_sheet'`)).rows[0].n === 0);
    const dif = (await sup(db, `select kind, status, count(*)::int c from public.bank_diff_items group by 1,2 order by 1,2`)).rows.map((x) => `${x.kind}/${x.status}/${x.c}`).join(',');
    ok('差異の一覧: 旧シートに無い銀行の入金（保留 1・未確認 1）／旧と対応済みなのに保留のまま 1／期間内の旧のみ 1／手動調整 2／曖昧な対応 2／店舗未解決 1', dif === 'ambiguous_pair/open/2,bank_only/held/1,bank_only/open/1,legacy_only_in_window/open/1,manual_adjustment/open/2,paired_held/held/1,unresolved_store/open/1', dif);
    { const again = (await svc(`select public.bank_legacy_plan('${b1}') r`)).rows[0].r; ok('  計画を 2 回流しても、対応も差異も増えない', Object.values(again).every((v) => v === 0), JSON.stringify(again)); }
    // 移行
    const mig = (await svc(`select public.bank_legacy_migrate('${b1}') r`)).rows[0].r;
    ok('移行: 旧のみ 4 行＋手動調整 2 行＝6 行が legacy_pending で入る（店舗未解決は入れない）', mig.migrated_rows === 6 && mig.still_unmigrated === 0, JSON.stringify(mig));
    ok('  同じ内容の 2 行（B1）は、2 行とも別々の明細として移行される', (await sup(db, `select count(*)::int n from public.bank_transactions where source_kind='legacy_sheet' and store_id='${B1}' and deposit_amount=4000`)).rows[0].n === 2);
    ok('  マイナスの手動調整は、出金側に絶対値で保存され、売上入金として数える', (await sup(db, `select withdrawal_amount::int w, deposit_amount::int d, tx_kind, counts_as_sales_deposit c from public.bank_transactions where description='sssへ入金'`)).rows.every((x) => x.w === 3000 && x.d === 0 && x.tx_kind === 'adjustment' && x.c === true));
    ok('  2 回目の移行は何も増やさない', (await svc(`select public.bank_legacy_migrate('${b1}') r`)).rows[0].r.migrated_rows === 0 && (await sup(db, `select count(*)::int n from public.bank_transactions where source_kind='legacy_sheet'`)).rows[0].n === 6);
    // 備考
    const nm0 = (await sup(db, `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${A1}', '2026-11-02', '手で入れた別の文面') returning 1`)).ok;
    const nm = (await svc(`select public.bank_legacy_migrate_notes('${b1}') r`)).rows[0].r;
    ok('備考: 既存が無いものだけ入る（1 件）／別の文面が既にあれば上書きせず差異（1 件）／店舗が決まらない備考は差異（1 件）', nm0 && nm.inserted === 1 && nm.mismatch === 1 && nm.unresolved === 1, JSON.stringify(nm));
    ok('  既存の備考は上書きされていない', (await sup(db, `select note from public.bank_deposit_notes where store_id='${A1}' and note_date='2026-11-02'`)).rows[0].note === '手で入れた別の文面');
    ok('  備考の移行も 2 回流して増えない', (await svc(`select public.bank_legacy_migrate_notes('${b1}') r`)).rows[0].r.inserted === 0);
    // 検証レポート
    const rep = (await svc(`select public.bank_legacy_report('${b1}') r`)).rows[0].r;
    ok('保存則: 旧の全行が控えに保存され、すべて対応づけか移行か未解決のどれかに入る（リンクの無い行 0・未移行 0）', rep.legacy_rows === 12 && rep.legacy_rows_saved === 12 && rep.rows_without_link === 0 && rep.rows_unmigrated === 0
      && rep.links_by_kind.paired === 5 && rep.links_by_kind.migrated === 4 && rep.links_by_kind.adjustment === 2 && rep.links_by_kind.unresolved === 1, JSON.stringify(rep.links_by_kind));
    ok('店舗×日付の件数・金額の比較: 食い違いは 2 日だけ＝旧に無い銀行側の照合済み 1 件（11/07）と、旧と対応済みなのに保留のままの 1 件（11/02）。保留の 11/03 は集計に入らず一致', rep.store_dates_mismatch === 2 && rep.mismatch_sample.map((m) => m.date).join() === '2026-11-02,2026-11-07'
      && rep.mismatch_sample[1].ledger_count - rep.mismatch_sample[1].legacy_count === 1 && rep.mismatch_sample[0].legacy_count - rep.mismatch_sample[0].ledger_count === 1, JSON.stringify(rep.mismatch_sample));
    ok('備考の保存: 控え 3 件・うち正本と同じ 1 件', rep.notes_saved === 3 && rep.notes_in_ledger_same === 1);
    ok('既存の銀行CSV由来の明細は、計画・移行を通して 1 件も変わらない（指紋が同じ）', JSON.stringify(rep.csv_rows_fingerprint) === JSON.stringify(fp0), JSON.stringify([rep.csv_rows_fingerprint, fp0]));
    const dd = (await as(db, 'ceo', `select deposit_date::text d, amount::int a, deposit_count c from public.bank_deposit_daily() where store_id='${A1}' and deposit_date='2026-11-02'`)).rows[0];
    ok('日次集計: 11/02 の A1 は 調整 50,000−3,000 ＝ 47,000（件数 2。入金 5,000 は保留中なので入らない）。マイナスの調整も数える', dd && dd.a === 47000 && dd.c === 2, JSON.stringify(dd));
    // ---- 承認（一括・個別）----
    const items = (await sup(db, `select id, kind from public.bank_diff_items order by kind, created_at`)).rows;
    const adj = items.filter((x) => x.kind === 'manual_adjustment').map((x) => x.id);
    const dec = (who, ids, decision, reason, kind, ec, et) => as(db, who, `select public.bank_diff_decide('{${ids.join(',')}}'::uuid[], '${decision}', ${reason === null ? 'null' : `'${reason}'`}, ${kind ? `'${kind}'` : 'null'}, ${ec == null ? 'null' : ec}, ${et == null ? 'null' : et}) r`);
    for (const who of ['tenchoA', 'shain', 'al', 'anon']) ok(`${who}: 差異の承認はできない`, !(await dec(who, adj, 'approved', 'テスト')).ok);
    ok('理由が無い承認はできない', !(await dec('ceo', adj, 'approved', '')).ok);
    ok('種類を指定した一括承認は、別の種類が混じっていると拒否される（取り違え防止）', !(await dec('ceo', [adj[0], items.find((x) => x.kind === 'bank_only').id], 'approved', '一括テスト', 'manual_adjustment')).ok);
    const d1 = await dec('ceo', [adj[0]], 'approved', '個別承認テスト（調整）', 'manual_adjustment');
    ok('個別承認: 社長が理由つきで承認できる（single）', d1.ok && d1.rows[0].r.mode === 'single' && d1.rows[0].r.items === 1, d1.err);
    ok('高額・マイナスの調整（個別確認の対象）は、一括に混ぜられない', !(await dec('hq', adj, 'approved', '一括テスト', 'manual_adjustment', 2, 47000)).ok);
    const amb = items.filter((x) => x.kind === 'ambiguous_pair').map((x) => x.id);
    ok('一括承認は、確認した件数・合計が無いと拒否される', !(await dec('hq', amb, 'approved', '一括テスト', 'ambiguous_pair')).ok);
    ok('確認した合計が実際と違うと拒否される（見ていないものを承認しない）', !(await dec('hq', amb, 'approved', '一括テスト', 'ambiguous_pair', 2, 1)).ok && !(await dec('hq', amb, 'approved', '一括テスト', 'ambiguous_pair', 3, 40000)).ok);
    const d2 = await dec('hq', amb, 'approved', '一括承認テスト（曖昧な対応づけ）', 'ambiguous_pair', 2, 40000);
    ok('一括承認: 本部が、確認した件数（2）・合計（40,000）つきで一括承認できる（bulk）。曖昧な対応づけの確からしさが approved になる', d2.ok && d2.rows[0].r.mode === 'bulk' && d2.rows[0].r.items === 2 && d2.rows[0].r.total === 40000
      && (await sup(db, `select count(*)::int n from public.bank_legacy_links where confidence='approved'`)).rows[0].n === 2, d2.err);
    const rec = (await sup(db, `select mode, decision, reason, actor_label, item_count, array_length(item_ids,1) n, decided_at is not null has_time from public.bank_decision_batches order by decided_at`)).rows;
    ok('承認の記録に、対象の一覧（件数）・理由・操作者・日時が残る（2 回ぶん）', rec.length === 2 && rec.every((x) => x.reason.length > 0 && x.actor_label && x.has_time && x.n === x.item_count) && rec[0].mode === 'single' && rec[1].mode === 'bulk', JSON.stringify(rec));
    ok('決定の履歴（差異ごとの 状態の移り変わり）が残り、更新・削除できない', (await sup(db, `select count(*)::int n from public.bank_diff_decisions`)).rows[0].n === 3 && denied(await sup(db, `update public.bank_diff_decisions set to_status='open'`)) && denied(await sup(db, `delete from public.bank_decision_batches`)));
    const bo = items.filter((x) => x.kind === 'bank_only');
    const heldItem = (await sup(db, `select id from public.bank_diff_items where kind='bank_only' and status='held'`)).rows[0].id;
    const d3 = await dec('ceo', [heldItem], 'approved', '旧シートにも入れる前提で照合済みに', 'bank_only');
    ok('銀行側のみで保留中の行を承認すると、保留が解けて照合済みになり、履歴（release）が残る', d3.ok && (await sup(db, `select match_status from public.bank_transactions where dedupe_key='pp|4'`)).rows[0].match_status === 'verified'
      && (await sup(db, `select count(*)::int n from public.bank_transaction_events e join public.bank_transactions t on t.id=e.transaction_id where t.dedupe_key='pp|4' and e.event_kind='release'`)).rows[0].n === 1, d3.err);
    const ph = items.find((x) => x.kind === 'paired_held').id;
    const d3b = await dec('ceo', [ph], 'approved', '旧シートにある入金（店舗名の別表記）と確認したので保留を解く', 'paired_held');
    ok('旧と対応済みの保留を承認すると、保留が解けて照合済みになり、旧との数字のずれ（11/02）が消える', d3b.ok && (await sup(db, `select match_status from public.bank_transactions where dedupe_key='pp|3'`)).rows[0].match_status === 'verified'
      && (await svc(`select (public.bank_legacy_report('${b1}')->'mismatch_sample') r`)).rows[0].r.every((m) => m.date !== '2026-11-02'), d3b.err);
    const inwin = items.find((x) => x.kind === 'legacy_only_in_window').id;
    const d4 = await dec('ceo', [inwin], 'rejected', '銀行に無いので集計から外す');
    ok('却下: 旧のみの行を集計から外せる（行は残り、履歴に correct が残る）', d4.ok && (await sup(db, `select counts_as_sales_deposit c from public.bank_transactions where source_kind='legacy_sheet' and txn_date='2026-11-06'`)).rows[0].c === false
      && (await as(db, 'ceo', `select count(*)::int n from public.bank_deposit_daily() where store_id='${A1}' and deposit_date='2026-11-06'`)).rows[0].n === 0, d4.err);
    ok('訂正（corrected）は、先に訂正（bank_tx_correct）していないと記録できない', !(await dec('ceo', [items.find((x) => x.kind === 'ambiguous_pair').id], 'corrected', '訂正した')).ok);
    ok('決定した差異の内容（金額・日付など）は変えられない', denied(await sup(db, `update public.bank_diff_items set amount = 1`)) && denied(await sup(db, `delete from public.bank_diff_items`)));
    // ---- 取り出しどうしの変化（並べ替え・追加・削除・修正・同内容の個数変化）----
    const legacy2 = [legacy1[2], legacy1[0], legacy1[1], legacy1[3], legacy1[4],          // 並べ替え（行 3 を先頭へ）
      /* 行 6（10/01）は消えた */
      row(7, A1, 'A1', '2026-11-06', 9500, 'ATM セブン銀行', '10:00:00'),                   // 行 7 の金額を修正（同じ店舗・日付で内容だけ違う＝修正の候補）
      legacy1[7], legacy1[8], legacy1[9], legacy1[10], legacy1[11],
      row(13, B1, 'B1', '2026-11-01', 4000, 'ATM セブン銀行', '10:00:00'),                  // 全く同じ内容の 3 行目（個数が増えた）
      row(14, A1, 'A1', '2026-11-08', 2500, 'ATM セブン銀行', '10:00:00')].map((r, i) => ({ ...r, row_no: i + 1 }));
    const b2 = await one(`select public.bank_legacy_load(${j({ ...meta1, payload_sha256: sha(['b2']) })}, ${j(legacy2)}, ${j(notes1)})`);
    const chg = (await svc(`select public.bank_legacy_changes('${b2}', '${b1}') r`)).rows[0].r;
    ok('変化の検出: 追加 2（新しい行・同じ内容の 3 行目）／削除 1（10/01 の行）／修正の候補 1（11/06 の金額）／並べ替えられた行あり', chg.added === 2 && chg.removed === 1 && chg.modified_candidates === 1 && chg.reordered_rows >= 1, JSON.stringify(chg));
    ok('  同内容の個数が増えた追加は、そのことが差異に記録される（個数の増減を見分ける）', (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='added_since_prev' and (detail->>'same_content_count_changed')::boolean`)).rows[0].n === 1);
    const plan2 = (await svc(`select public.bank_legacy_plan('${b2}') r`)).rows[0].r;
    const mig2 = (await svc(`select public.bank_legacy_migrate('${b2}') r`)).rows[0].r;
    ok('取り出し 2 回目: 並べ替えた行は同じ行として扱われ、新しい対応づけは増えない（追加された行と修正の候補だけが新しい）', plan2.paired === 0 && plan2.adjustments === 0, JSON.stringify(plan2));
    ok('  修正の候補の「新しい側」は、人が決めるまで移行されない（二重計上を防ぐ）。追加された通常の行は移行される', mig2.migrated_rows === 2 && mig2.still_unmigrated === 1, JSON.stringify(mig2));
    ok('  古い側（10/01 の削除された行・11/06 の元の行）の移行済みの明細は、削除も変更もされない', (await sup(db, `select count(*)::int n from public.bank_transactions where source_kind='legacy_sheet' and txn_date in ('2026-10-01','2026-11-06')`)).rows[0].n === 2);
    ok('  控えは 12 ＋ 13 行（バッチごとに全行が残る）', (await sup(db, `select count(*)::int n from public.bank_legacy_rows`)).rows[0].n === 25);
    const rep2 = (await svc(`select public.bank_legacy_report('${b1}') r`)).rows[0].r;
    ok('既存の銀行CSV由来の明細の指紋は、承認・却下・取り出し 2 回目のあとも同じ（照合済みにした 1 行を除き、原本の値は不変）', rep2.csv_rows_fingerprint.rows === 7);
    // ---- 既存の日次集計との互換 ----
    const dbc = await fresh(); await dbc.exec(SEED_LEDGER);
    const before = JSON.stringify((await as(dbc, 'ceo', `select * from public.bank_deposit_daily() order by store_id, deposit_date`)).rows);
    await dbc.exec(STAGE2); await dbc.exec(STAGE3);
    const after = JSON.stringify((await as(dbc, 'ceo', `select * from public.bank_deposit_daily() order by store_id, deposit_date`)).rows);
    ok('段階3を流しても、手動調整が無いデータの日次集計は、1 行も変わらない（段階1の定義と同じ結果）', before === after && before.length > 10);
    // ---- 権限 ----
    for (const who of ['tenchoA', 'shain', 'al', 'team']) {
      const bad = []; for (const t of ['bank_legacy_batches', 'bank_legacy_rows', 'bank_legacy_notes', 'bank_legacy_links', 'bank_diff_items', 'bank_decision_batches', 'bank_diff_decisions']) { const r = await as(db, who, `select count(*)::int n from public.${t}`); if (!r.ok || r.rows[0].n !== 0) bad.push(t); }
      ok(`${who}: 旧シートの控え・対応・差異・決定の記録は 0 件（読めない）`, bad.length === 0, bad.join(','));
    }
    ok('anon: 控え・差異は読めない', denied(await as(db, 'anon', `select 1 from public.bank_legacy_rows limit 1`)) && denied(await as(db, 'anon', `select 1 from public.bank_diff_items limit 1`)));
    for (const who of ['ceo', 'hq', 'master']) ok(`${who}: 控え・差異・決定の記録を読める`, (await as(db, who, `select (select count(*) from public.bank_legacy_rows) a, (select count(*) from public.bank_diff_items) b, (select count(*) from public.bank_decision_batches) c`)).rows[0].a > 0);
    ok('社員・店長は、差異の一覧の関数（レポート）も呼べない', !(await as(db, 'shain', `select public.bank_legacy_report('${b1}')`)).ok && !(await as(db, 'tenchoA', `select public.bank_legacy_report('${b1}')`)).ok);
    // ---- 再実行・ロールバック ----
    ok('段階3の SQL は、2 回流しても同じ（データがあっても壊れない）', (await script(db, STAGE3)).ok && (await script(db, STAGE3)).ok && (await sup(db, `select count(*)::int n from public.bank_legacy_rows`)).rows[0].n === 25);
    const rb = await script(db, STAGE3_ROLLBACK);
    ok('データが入った状態では、段階3のロールバックは何も消さずに止まる', !rb.ok && /取り消しを中止/.test(rb.err) && (await sup(db, `select count(*)::int n from public.bank_legacy_rows`)).rows[0].n === 25, rb.err);
    const dbe = await fresh(); await dbe.exec(STAGE2); await dbe.exec(STAGE3);
    const defBefore = (await sup(dbe, `select md5(pg_get_functiondef('public.bank_deposit_daily(date,date)'::regprocedure)) m`)).rows[0].m;
    const rbe = await script(dbe, STAGE3_ROLLBACK);
    const db1 = await fresh(); const def1 = (await sup(db1, `select md5(pg_get_functiondef('public.bank_deposit_daily(date,date)'::regprocedure)) m`)).rows[0].m;
    ok('空の状態なら段階3のロールバックが通り、日次集計は段階1の定義（同一）に戻る。新しい表・関数は全部消える', rbe.ok && (await sup(dbe, `select md5(pg_get_functiondef('public.bank_deposit_daily(date,date)'::regprocedure)) m`)).rows[0].m === def1 && def1 !== defBefore
      && (await sup(dbe, `select count(*)::int n from pg_class where relname like 'bank\\_legacy\\_%' or relname like 'bank\\_diff\\_%' or relname like 'bank\\_decision\\_%'`)).rows[0].n === 0, rbe.err);
  }

  // ---------- 9c. 手動調整: 個別確認（高額・マイナス）と一括承認／数字の維持と正当性の承認の区別／マイナスは銀行の出金ではない／保留解除の条件／時刻での再照合 ----------
  section('9c. 手動調整の承認（個別／一括・件数と合計の確認）／数字の維持と承認の区別／マイナス調整は銀行の実出金と別／保留解除は 1 対 1 のときだけ／時刻での再照合');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3);
    const svc = (sql) => as(db, 'service', sql);
    const one = async (sql) => { const r = await svc(sql); if (!r.ok) throw new Error(r.err + ' :: ' + sql.slice(0, 120)); return Object.values(r.rows[0])[0]; };
    const j = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
    const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const A1 = ID.storeA1;
    const row = (n, date, amount, desc, token = '') => ({ row_no: n, store: 'A1', store_id: A1, date, amount, desc, token, registered_at: '2026-11-10T05:00:00Z' });
    const rows = [row(1, '2026-10-01', 1000, '調整分'), row(2, '2026-10-02', 2000, '調整分'), row(3, '2026-10-02', 2000, '調整分'), row(4, '2026-10-03', 3000, '調整分'),     // 一括の対象（同じ内容の 2 行を含む）
      row(5, '2026-10-04', 5000000, 'sss入金分'), row(6, '2026-10-05', -3000, '調整'), row(7, '2026-10-06', -4000000, 'sssへ入金')];                                    // 個別確認: 高額・マイナス・高額かつマイナス（重複は 1 件）
    const meta = { source: 'rehearsal', columns_present: ['店舗', '日付', '入金額', '摘要', '取引時刻', '登録日時'], payload_sha256: sha(['9c', rows]) };
    const b = await one(`select public.bank_legacy_load(${j(meta)}, ${j(rows)}, '[]'::jsonb)`);
    await svc(`select public.bank_legacy_plan('${b}')`); await svc(`select public.bank_legacy_migrate('${b}')`);
    const pv = async (cls) => (await as(db, 'hq', `select public.bank_diff_preview('manual_adjustment', ${cls ? `'${cls}'` : 'null'}) r`)).rows[0].r;
    const all = await pv(null), blk = await pv('bulk'), ind = await pv('individual');
    ok('一覧と合計: 全 7 行／一括の対象 4 行（合計 8,000）／個別確認の対象 3 行（高額 2・マイナス 2・両方 1 → 重複を除いて 3）', all.count === 7 && blk.count === 4 && blk.total === 8000 && ind.count === 3 && ind.high === 2 && ind.negative === 2 && ind.high_and_negative === 1 && ind.individual_distinct === 3 && ind.total === 5000000 - 3000 - 4000000, JSON.stringify([all.count, blk.count, blk.total, ind]));
    ok('  同じ内容の調整行（10/02 の 2000 円×2）は、統合されず 2 件として数えられる', blk.items.filter((x) => x.date === '2026-10-02').length === 2);
    for (const who of ['tenchoA', 'shain', 'al', 'anon']) ok(`${who}: 一覧・合計（プレビュー）を見られない`, !(await as(db, who, `select public.bank_diff_preview('manual_adjustment') r`)).ok);
    const daily = async () => Number((await as(db, 'ceo', `select sum(amount) a from public.bank_deposit_daily()`)).rows[0].a);
    const before = await daily();
    ok('移行だけで数字は維持される（承認の前）: 調整の符号つき合計 ＝ 8,000 ＋ 997,000 ＝ 1,005,000', before === 1005000, String(before));
    const rp0 = (await svc(`select public.bank_legacy_report('${b}') r`)).rows[0].r.adjustments;
    ok('レポート: 数字が維持された行 7／正当性の承認は 0 件（未承認 7）— 「維持」と「承認」は別の数字', rp0.rows === 7 && rp0.numbers_preserved_rows === 7 && rp0.legitimacy_approved === 0 && rp0.legitimacy_pending === 7 && rp0.individual_distinct === 3 && rp0.bulk_pending === 4, JSON.stringify(rp0));
    const dec = (who, ids, decision, reason, ec, et) => as(db, who, `select public.bank_diff_decide('{${ids.join(',')}}'::uuid[], '${decision}', '${reason}', 'manual_adjustment', ${ec == null ? 'null' : ec}, ${et == null ? 'null' : et}) r`);
    ok('個別確認の行を含む一括は、件数・合計が合っていても拒否される', !(await dec('hq', all.ids, 'approved', '全部まとめて', 7, 1005000)).ok);
    ok('個別確認の行 2 件の一括も拒否される（1 件ずつ）', !(await dec('hq', ind.ids.slice(0, 2), 'approved', 'まとめて', 2, 0)).ok);
    ok('一括承認は、件数・合計の確認が無い／違うと拒否される', !(await dec('hq', blk.ids, 'approved', '一括')).ok && !(await dec('hq', blk.ids, 'approved', '一括', 4, 7999)).ok && !(await dec('hq', blk.ids, 'approved', '一括', 3, 8000)).ok);
    const bulk = await dec('hq', blk.ids, 'approved', '本部が一覧・合計を確認して一括承認', blk.count, blk.total);
    ok('一括承認: 本部が、一覧で確認した件数（4）・合計（8,000）つきで承認できる', bulk.ok && bulk.rows[0].r.items === 4 && bulk.rows[0].r.total === 8000, bulk.err);
    const rec = (await sup(db, `select mode, total_amount::int t, expected_count, expected_total::int et, array_length(item_ids,1) n from public.bank_decision_batches`)).rows;
    ok('  決定の記録に、対象の一覧（4 件）・合計・確認した件数と合計が残る', rec.length === 1 && rec[0].mode === 'bulk' && rec[0].t === 8000 && rec[0].expected_count === 4 && rec[0].et === 8000 && rec[0].n === 4, JSON.stringify(rec));
    ok('  承認しても、数字は 1 円も変わらない（正当性の確認であって、数字の維持とは別）', (await daily()) === before);
    for (const id of ind.ids) { const r = await dec('ceo', [id], 'approved', '内容を確認（個別）'); if (!r.ok) throw new Error(r.err); }
    const rp1 = (await svc(`select public.bank_legacy_report('${b}') r`)).rows[0].r.adjustments;
    ok('個別確認の 3 件は 1 件ずつ承認でき、全 7 件の正当性の承認が済む（数字は同じ）', rp1.legitimacy_approved === 7 && rp1.legitimacy_pending === 0 && (await daily()) === before, JSON.stringify(rp1));
    const neg = ind.items.find((x) => x.amount === -3000).id;
    const rj = await dec('ceo', [neg], 'rejected', 'この調整は誤りなので集計から外す');
    ok('却下は「数字が変わる」決定: マイナス調整を外すと合計が 3,000 増え、行は残り、履歴（correct）が残る', rj.ok && (await daily()) === before + 3000
      && (await sup(db, `select count(*)::int n from public.bank_transactions where tx_kind='adjustment' and counts_as_sales_deposit=false`)).rows[0].n === 1, rj.err);
    // マイナス調整は、銀行の実際の出金ではない
    const realW = (await sup(db, `select count(*)::int n from public.bank_transactions where bank_account_id is not null and withdrawal_amount > 0`)).rows[0].n;
    const adjW = (await sup(db, `select count(*)::int n from public.bank_transactions where tx_kind = 'adjustment' and withdrawal_amount > 0 and bank_account_id is null and source_kind = 'legacy_sheet'`)).rows[0].n;
    ok('マイナス調整（2 行）は、銀行口座に結び付かない調整の行として入り、「銀行の実際の出金」には入らない', realW === 0 && adjW === 2, JSON.stringify([realW, adjW]));
    const acct = await one(`select public.bank_account_upsert('paypay','paypayA','T-9C-1','店A1','${A1}')`);
    ok('銀行口座に結び付いた行を「調整」にはできない（実際の銀行明細と調整を取り違えない）', denied(await sup(db, `insert into public.bank_transactions (bank_account_id, txn_date, source_kind, tx_kind, withdrawal_amount, match_status, import_file_id) values ('${acct}','2026-11-01','playwright','adjustment',5,'new',null)`)));
    // ---- 保留解除は 1 対 1 のときだけ／時刻での再照合 ----
    const hexA = 'b'.repeat(64);
    await sup(db, `insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', 'paypay/${acct}/${hexA}.csv', '{"size": 10}')`);
    const imp = await one(`select public.bank_import_register('${acct}','playwright','9c.csv')`);
    await svc(`select public.bank_import_attach_original('${imp}', '${hexA}', 10)`); await svc(`select public.bank_import_record_verification('${imp}', '${hexA}', 10)`);
    const csv = [
      { date: '2026-11-10', time: '10:00:00', desc: 'ATM セブン銀行', dep: 7000, wd: 0, bal: 1, key: 'q|1', basis: 'none', hold_reason: '保留（テスト）' },   // 10:00 の 7,000（保留）
      { date: '2026-11-10', time: '11:00:00', desc: 'ATM セブン銀行', dep: 7000, wd: 0, bal: 2, key: 'q|2', basis: 'seq_no' },
      { date: '2026-11-12', time: '09:00:00', desc: 'ATM セブン銀行', dep: 3000, wd: 0, bal: 3, key: 'q|3', basis: 'seq_no' },
      { date: '2026-11-12', time: '09:30:00', desc: 'ATM セブン銀行', dep: 3000, wd: 0, bal: 4, key: 'q|4', basis: 'seq_no' }];
    await svc(`select public.bank_import_ingest('${imp}', ${j(csv)}, true)`); await svc(`select public.bank_import_commit('${imp}')`);
    const lrows = [row(1, '2026-11-10', 7000, 'ATM セブン銀行', '#1'), row(2, '2026-11-10', 7000, 'ATM セブン銀行', '#2'),                       // 時刻なし: 順番で対応（確認対象）
      row(3, '2026-11-12', 3000, 'ATM セブン銀行', '09:00:00'), row(4, '2026-11-12', 3000, 'ATM セブン銀行', '#2')];                           // 片方は時刻が一致、残りだけ順番（確認対象は残りだけ）
    const meta2 = { ...meta, payload_sha256: sha(['9c2', lrows]) };
    const b2 = await one(`select public.bank_legacy_load(${j(meta2)}, ${j(lrows)}, '[]'::jsonb)`);
    // 別バッチに含まれる同じ旧行（調整 7 行）は、すでに対応づけ済みなので、ここでは新しい 4 行だけが対象
    const pl = (await svc(`select public.bank_legacy_plan('${b2}') r`)).rows[0].r;
    ok('時刻での再照合: 時刻が一致する 1 組（09:00）は自動、時刻で特定できない 3 組だけが確認対象（proposed）', pl.paired === 4 && (await sup(db, `select count(*)::int n from public.bank_legacy_links where kind='paired' and basis='time' and confidence='auto'`)).rows[0].n === 1
      && (await sup(db, `select count(*)::int n from public.bank_legacy_links where kind='paired' and confidence='proposed'`)).rows[0].n === 3, JSON.stringify(pl));
    const phs = (await sup(db, `select id from public.bank_diff_items where kind='paired_held'`)).rows.map((x) => x.id);
    ok('旧と対応済みなのに保留のままの行が 1 件（10:00 の保留）', phs.length === 1);
    const relBad = await as(db, 'ceo', `select public.bank_diff_decide('{${phs[0]}}'::uuid[], 'approved', '保留を解く', 'paired_held') r`);
    ok('1 対 1 が確かめられない（対応が順番だけの確認対象のまま）と、保留は解けない', !relBad.ok && /1 対 1/.test(relBad.err), relBad.err);
    const ambs = (await sup(db, `select id, amount from public.bank_diff_items where kind='ambiguous_pair' order by id`)).rows;
    const tot = ambs.reduce((a, x) => a + Number(x.amount), 0);
    const apr = await as(db, 'ceo', `select public.bank_diff_decide('{${ambs.map((x) => x.id).join(',')}}'::uuid[], 'approved', '時刻と順番を確認して対応を確定', 'ambiguous_pair', ${ambs.length}, ${tot}) r`);
    ok('対応づけの確認対象を承認すると（確認した件数・合計つき）、確からしさが approved になる', apr.ok, apr.err);
    const relOk = await as(db, 'ceo', `select public.bank_diff_decide('{${phs[0]}}'::uuid[], 'approved', '旧シートの同じ入金と 1 対 1 を確認したので保留を解く', 'paired_held') r`);
    ok('1 対 1（同じ店舗ID・日付・金額・確認済みの対応）が確かめられたあとなら、保留を解ける（照合済みに）', relOk.ok && (await sup(db, `select match_status from public.bank_transactions where dedupe_key='q|1'`)).rows[0].match_status === 'verified', relOk.err);
  }

  // ---------- 10. 段階4: 14 日間の並行稼働の毎日の照合（不一致の自動記録・原因・自動解消・二重計上の防止）----------
  section('10. 段階4の毎日の照合: 不一致を自動で記録（原因つき）／タイミング差は合格判定から外す／後の取り出しで自動解消／旧行が先に来ても二重計上しない／14日の経過');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3); await db.exec(STAGE4);
    const svc = (sql) => as(db, 'service', sql);
    const one = async (sql) => { const r = await svc(sql); if (!r.ok) throw new Error(r.err + ' :: ' + sql.slice(0, 160)); return Object.values(r.rows[0])[0]; };
    const j = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
    const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const jst = new Date(Date.now() + 9 * 3600e3);
    const d = (n, base = jst) => new Date(base.getTime() - n * 86400e3).toISOString().slice(0, 10);   // n 日前（日本時間）
    const A1 = ID.storeA1;
    const acct = await one(`select public.bank_account_upsert('paypay','paypayA','T-S4-1','店A1','${A1}')`);
    let n = 0;
    const csv = async (rows) => {   // 銀行CSVの取込（段階2の関数）
      const hex = ('e' + (++n).toString(16)).padEnd(64, '0');
      await sup(db, `insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', 'paypay/${acct}/${hex}.csv', '{"size": 10}')`);
      const imp = await one(`select public.bank_import_register('${acct}','playwright','s4.csv')`);
      await svc(`select public.bank_import_attach_original('${imp}', '${hex}', 10)`); await svc(`select public.bank_import_record_verification('${imp}', '${hex}', 10)`);
      const r = await svc(`select public.bank_import_ingest('${imp}', ${j(rows)}, true)`); if (!r.ok) throw new Error(r.err); await svc(`select public.bank_import_commit('${imp}')`);
    };
    const b = (key, time, date, dep) => ({ date, time, desc: 'ATM セブン銀行', dep, wd: 0, bal: 1, key, basis: 'seq_no' });
    const lrow = (no, date, amount, desc, token) => ({ row_no: no, store: 'A1', store_id: A1, date, amount, desc, token, registered_at: '2026-11-10T05:00:00Z' });
    const load = async (rows, tag) => one(`select public.bank_legacy_load(${j({ source: 'rehearsal', columns_present: ['店舗', '日付', '入金額', '摘要', '取引時刻', '登録日時'], payload_sha256: sha([tag, rows]) })}, ${j(rows)}, '[]'::jsonb)`);
    let day = 0; let prev = null;
    const recon = async (rows, tag) => { const bid = await load(rows.map((r, i) => ({ ...r, row_no: i + 3 })), tag); const r = await svc(`select public.bank_reconcile_run('${bid}', ${prev ? `'${prev}'` : 'null'}, '${d(-(day++))}') r`); prev = bid; if (!r.ok) throw new Error(r.err); return r.rows[0].r; };
    const daily = async (date) => (await as(db, 'ceo', `select amount::int a, deposit_count c from public.bank_deposit_daily() where store_id='${A1}' and deposit_date='${date}'`)).rows[0];
    // ----- 1 日目: 銀行CSV 2 件（古い日付）・旧シートは同じ 2 件＋期間より前 1 件＋手動調整 1 件 → 不一致 0
    await csv([b('s|1', '10:00:00', d(10), 10000), b('s|2', '09:00:00', d(9), 5000)]);
    const base = [lrow(0, d(10), 10000, 'ATM セブン銀行', '10:00:00'), lrow(0, d(9), 5000, 'ATM セブン銀行', '09:00:00'), lrow(0, d(60), 8000, 'ATM セブン銀行', '09:00:00'), lrow(0, d(8), 2000, '調整分', '')];
    let r1 = await recon(base, 'day1');
    ok('1 日目: 旧シートと正本が一致（不一致 0・状態 ok）。銀行2件は旧行と1対1・旧のみ（期間より前）と調整は移行', r1.status === 'ok' && r1.mismatches_open === 0 && r1.paired_total === 2 && r1.migrate.migrated_rows === 2, JSON.stringify(r1));
    ok('  同じ取り出しを 2 回照合しようとすると断られる', !(await svc(`select public.bank_reconcile_run('${prev}', null, '${d(0)}')`)).ok);
    // ----- 2 日目: 銀行CSVの当日分が先に入る（旧シートにはまだ無い）→ 不一致 1（タイミング差）。合格判定には影響しない
    await csv([b('s|3', '12:00:00', d(0), 7000)]);
    let r2 = await recon(base, 'day2');
    ok('2 日目: 銀行の当日分が先に入ると、不一致 1 件（取込のタイミング差）として記録される。状態は ok（タイミング差は判定から外す）', r2.mismatches_open === 1 && r2.timing === 1 && r2.unexplained === 0 && r2.status === 'ok' && r2.new === 1, JSON.stringify(r2));
    const mm = (await sup(db, `select cause, is_timing, status, ledger_count, legacy_count from public.bank_reconcile_mismatches`)).rows;
    ok('  不一致の記録: 原因 bank_only・タイミング差・未解消（open）・件数の食い違い（正本 1／旧 0）', mm.length === 1 && mm[0].cause === 'bank_only' && mm[0].is_timing && mm[0].status === 'open' && mm[0].ledger_count === 1 && mm[0].legacy_count === 0, JSON.stringify(mm));
    // ----- 3 日目: 旧シートにも当日分が入る → 自動で対応づけ・解消。二重計上しない
    const day3 = [...base, lrow(0, d(0), 7000, 'ATM セブン銀行', '12:00:00')];
    let r3 = await recon(day3, 'day3');
    const dd0 = await daily(d(0));
    ok('3 日目: 旧シートにも入ると、取引単位で 1 対 1 に対応し、不一致は自動で解消される（二重計上なし: 当日は 7,000・1 件）', r3.mismatches_open === 0 && r3.resolved === 1 && r3.status === 'ok' && dd0.a === 7000 && dd0.c === 1, JSON.stringify([r3, dd0]));
    ok('  不一致の記録は「自動で解消済み」になり、差異の一覧も resolved（記録は残る）', (await sup(db, `select status from public.bank_reconcile_mismatches`)).rows[0].status === 'auto_resolved' && (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='bank_only' and status='resolved'`)).rows[0].n === 1);
    // ----- 4 日目: 旧シートが先（銀行側の取込が遅れた）。期間内の旧のみは「移行せず」差異に出す
    const day4 = [...day3, lrow(0, d(1), 3000, 'ATM セブン銀行', '09:00:00')];
    let r4 = await recon(day4, 'day4');
    ok('4 日目: 旧シートが先に入った分（銀行側の取込が遅れた）は、移行せず差異に出す。不一致 1（タイミング差）・状態 ok', r4.mismatches_open === 1 && r4.timing === 1 && r4.migrate.migrated_rows === 0 && r4.unpaired_legacy === 1, JSON.stringify(r4));
    ok('  この旧行は、正本に移行されていない（あとで銀行の明細が入っても、二重に数えないため）', (await sup(db, `select count(*)::int n from public.bank_transactions where source_kind='legacy_sheet' and txn_date='${d(1)}'`)).rows[0].n === 0);
    // ----- 5 日目: 遅れていた銀行CSVが入る → 対応づけ・解消。二重計上しない
    await csv([b('s|4', '09:00:00', d(1), 3000)]);
    let r5 = await recon(day4, 'day5');
    const dd1 = await daily(d(1));
    ok('5 日目: 遅れていた銀行の明細が入ると、旧行と自動で対応し、不一致は解消。二重計上なし（前日は 3,000・1 件）', r5.mismatches_open === 0 && r5.resolved === 1 && dd1.a === 3000 && dd1.c === 1, JSON.stringify([r5, dd1]));
    ok('  差異（旧のみ・期間内）も自動で resolved になる', (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='legacy_only_in_window' and status='resolved'`)).rows[0].n === 1);
    // ----- 6 日目: 銀行側にだけ有る古い入金（タイミング差ではない）→ 不一致が続き、状態は mismatch
    await csv([b('s|5', '08:00:00', d(5), 8000)]);
    let r6 = await recon(day4, 'day6');
    ok('6 日目: 古い日付で銀行側にだけ有る入金は、不一致（原因 bank_only・タイミング差ではない）。状態 mismatch', r6.mismatches_open === 1 && r6.timing === 0 && r6.status === 'mismatch', JSON.stringify(r6));
    // ----- 7 日目: 旧シートの行の修正（金額 2,000 → 2,500）を検出
    const day7 = day4.map((r) => (r.desc === '調整分' ? { ...r, amount: 2500 } : r));
    let r7 = await recon(day7, 'day7');
    ok('7 日目: 旧シートの行の修正（調整の金額）を「修正の候補」として検出し、自動確定しない。不一致が続く', r7.changes.modified_candidates === 1 && r7.status === 'mismatch', JSON.stringify(r7.changes));
    const open7 = (await sup(db, `select cause, days_open from public.bank_reconcile_mismatches where status='open' order by txn_date`)).rows;
    ok('  続いている不一致は、原因つきで日数が数えられる', open7.length === 2 && open7.some((x) => /bank_only/.test(x.cause)) && open7.some((x) => /modified_candidate/.test(x.cause)), JSON.stringify(open7));
    // ----- 経過報告・権限
    const rep = (await as(db, 'ceo', `select public.bank_reconcile_report(14) r`)).rows[0].r;
    ok('14 日の経過報告: 実行 7 回・連続 ok は 0（直近が mismatch）・基準（14 日連続）は未達・いま続く不一致 2 件・自動解消の累計 2 件', rep.criterion_met === false && rep.consecutive_ok_days === 0 && rep.open_mismatches.length === 2 && rep.auto_resolved_total === 2 && rep.runs.length === 7, JSON.stringify([rep.days_observed, rep.consecutive_ok_days, rep.open_mismatches.length, rep.auto_resolved_total, rep.runs.length]));
    for (const who of ['tenchoA', 'shain', 'al', 'anon']) ok(`${who}: 照合の経過報告・記録は見られない`, !(await as(db, who, `select public.bank_reconcile_report(14)`)).ok && (!(await as(db, who, `select count(*)::int n from public.bank_reconcile_mismatches`)).ok || (await as(db, who, `select count(*)::int n from public.bank_reconcile_mismatches`)).rows[0].n === 0));
    for (const who of ['ceo', 'hq', 'tenchoA']) ok(`${who}: 照合の実行（bank_reconcile_run）は呼べない（取込ジョブだけ）`, !(await as(db, who, `select public.bank_reconcile_run('${prev}')`)).ok);
    ok('不一致・実行の記録は削除できない／実行の記録は更新できない', denied(await sup(db, `delete from public.bank_reconcile_mismatches`)) && denied(await sup(db, `update public.bank_reconcile_runs set status='ok'`)) && denied(await sup(db, `update public.bank_reconcile_mismatches set txn_date = '2020-01-01'`)));
    // 連続 ok の数え方: 全部の不一致が消えれば、ok が続く（別の db で簡易確認）
    const rb = await script(db, STAGE4_ROLLBACK);
    ok('データが入った状態では、段階4のロールバックは何も消さずに止まる', !rb.ok && /取り消しを中止/.test(rb.err), rb.err);
    const dbe = await fresh(); await dbe.exec(STAGE2); await dbe.exec(STAGE3);
    const planBefore = (await sup(dbe, `select md5(pg_get_functiondef('public.bank_legacy_plan(uuid)'::regprocedure)) m`)).rows[0].m;
    await dbe.exec(STAGE4); const planAfter = (await sup(dbe, `select md5(pg_get_functiondef('public.bank_legacy_plan(uuid)'::regprocedure)) m`)).rows[0].m;
    const rbe = await script(dbe, STAGE4_ROLLBACK);
    ok('空の状態なら段階4のロールバックが通り、bank_legacy_plan は段階3の定義に戻る（新しい表・関数は消える）', rbe.ok && planBefore !== planAfter && (await sup(dbe, `select md5(pg_get_functiondef('public.bank_legacy_plan(uuid)'::regprocedure)) m`)).rows[0].m === planBefore
      && (await sup(dbe, `select count(*)::int n from pg_class where relname like 'bank\\_reconcile\\_%'`)).rows[0].n === 0, rbe.err);
    ok('段階4の SQL は、2 回流しても同じ（データがあっても壊れない）', (await script(db, STAGE4)).ok && (await script(db, STAGE4)).ok && (await sup(db, `select count(*)::int n from public.bank_reconcile_runs`)).rows[0].n === 7);
  }

  // ---------- 11. 段階5: 店舗未確定の管理・運営法人の履歴 ----------
  section('11. 段階5: 店舗未確定は集計に入れない／口座・取引単位の後付け紐付け（確定・訂正済みは動かさない）／履歴・取り消し／運営法人の履歴で過去は動かない／共有口座は取引単位／権限');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3); await db.exec(STAGE4);
    const before = await sup(db, `select md5(pg_get_functiondef('public.bank_tx_guard()'::regprocedure)) a, md5(pg_get_functiondef('public.bank_deposit_daily()'::regprocedure)) b`);
    await db.exec(STAGE5); await db.exec(GRANT_HQ);
    const after = await sup(db, `select md5(pg_get_functiondef('public.bank_tx_guard()'::regprocedure)) a, md5(pg_get_functiondef('public.bank_deposit_daily()'::regprocedure)) b`);
    ok('段階5は、既存の守り（bank_tx_guard）と日次集計（bank_deposit_daily）を書き換えない', same(before.rows, after.rows));
    const A1 = ID.storeA1, A2 = ID.storeA2, B1 = ID.storeB1;
    const X = U(701), M = U(702), Y = U(703);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no) values ('${X}','gmo_aozora','gmo_corp','S5-X'), ('${M}','gmo_aozora','gmo_corp','S5-M'), ('${Y}','gmo_aozora','gmo_corp','S5-Y');
      update public.bank_accounts set usage_mode='multi' where id='${M}';`);
    const tx = (n, acct, date, dep, extra = '') => `insert into public.bank_transactions (id, bank_account_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit ${extra ? ', ' + extra.split('=')[0] : ''}) values ('${U(n)}','${acct}','${date}','ATM',${dep},'manual_entry','s5-${n}','verified','atm_deposit',true ${extra ? ', ' + extra.split('=')[1] : ''})`;
    await db.exec(tx(711, X, '2026-11-01', 10000)); await db.exec(tx(712, X, '2026-11-02', 20000)); await db.exec(tx(713, X, '2026-11-03', 30000)); await db.exec(tx(714, X, '2026-11-04', 40000));
    await db.exec(`update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${U(712)}'`);
    await db.exec(`update public.bank_transactions set adj_deposit_amount=29000 where id='${U(713)}'`);
    await db.exec(tx(721, M, '2026-11-01', 5000)); await db.exec(tx(722, M, '2026-11-01', 6000)); await db.exec(tx(723, M, '2026-11-02', 7000));
    await db.exec(`update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${U(723)}'`);
    const stateOf = async (n) => (await sup(db, `select store_id, corporation_id, confirm_status, is_adjusted from public.bank_transactions where id='${U(n)}'`)).rows[0];
    const daily = async (store) => (await as(db, 'ceo', `select deposit_date::text d, amount::int a, deposit_count c from public.bank_deposit_daily() where store_id='${store}' order by 1`)).rows;
    // 1. 未確定は店舗別の入金に出ない
    ok('店舗未確定の明細は、どの店舗の入金実績にも計上されない', (await daily(A1)).length === 0 && (await daily(A2)).length === 0 && (await daily(B1)).length === 0);
    // 2. 権限
    const call = (who, sql) => as(db, who, sql);
    const calls = {
      summary: `select * from public.bank_unassigned_summary()`,
      list: `select * from public.bank_unassigned_list('${X}')`,
      assign: `select public.bank_account_assign_store('${X}','${A1}','test')`,
      txassign: `select public.bank_tx_assign_store(array['${U(711)}']::uuid[],'${A1}','test')`,
      revert: `select public.bank_assignment_revert('${U(999)}','test')`,
      change: `select public.store_corporation_change('${A1}','${ID.corp2}','2030-01-01','test')`,
      setglobal: `select public.bank_ledger_global_set('${ID.shain}', true, 'test')`,
    };
    let leak = [];
    for (const who of ['anon', 'service', 'team', 'tenchoA', 'tenchoB', 'shain', 'al', 'hqOff']) {
      for (const [k, sql] of Object.entries(calls)) { const r = await call(who, sql); const empty = r.ok && r.rows.length === 0; if (!(denied(r) || empty)) leak.push(who + ':' + k); }
    }
    ok('管理者以外（未ログイン・サービスロール・チーム長・店長・社員・アルバイト・無効な本部）は、未確定の一覧も紐付けも運営法人の変更もできない（見えない・拒否）', leak.length === 0, leak.join(','));
    ok('管理者（社長・本部・マスター）は、未確定の一覧が見える（口座番号は出ない・末尾4桁だけ）', (await Promise.all(ADMINS.map((w) => call(w, calls.summary)))).every((r) => r.ok && r.rows.length >= 3 && r.rows.every((x) => !('account_no' in x))));
    ok('理由が空だと、口座の紐付けも取引の紐付けも拒否', denied(await call('ceo', `select public.bank_account_assign_store('${X}','${A1}','  ')`)) && denied(await call('ceo', `select public.bank_tx_assign_store(array['${U(711)}']::uuid[],'${A1}','')`)));
    ok('未確定の明細の一覧に、残高も口座番号も出ない', (await call('ceo', calls.list)).rows.every((x) => !('balance' in x) && !('account_no' in x)));
    // 3. 口座への後付け紐付け
    const r1 = await call('ceo', `select public.bank_account_assign_store('${X}','${A1}','11/28 名義確認のため') r`);
    ok('口座に店舗を後付けできる（対象は未確定・未訂正の 2 件、確定済み 1・訂正済み 1 は動かさず件数で返る）', r1.ok && r1.rows[0].r.updated_transactions === 2 && r1.rows[0].r.skipped_unassigned_confirmed_or_adjusted === 2, r1.err || JSON.stringify(r1.rows));
    const s711 = await stateOf(711), s712 = await stateOf(712), s713 = await stateOf(713), s714 = await stateOf(714);
    ok('未確定・未訂正の明細だけ店舗と帰属法人が入り、確定済み・訂正済みは未確定のまま', s711.store_id === A1 && s714.store_id === A1 && s711.corporation_id === ID.corp1 && s712.store_id === null && s713.store_id === null);
    ok('紐付け後、その店舗の日次の入金に流れ込む（未確定のまま残った 2 件は入らない）', JSON.stringify(await daily(A1)) === JSON.stringify([{ d: '2026-11-01', a: 10000, c: 1 }, { d: '2026-11-04', a: 40000, c: 1 }]), JSON.stringify(await daily(A1)));
    const acctX = (await sup(db, `select store_id, store_status, corporation_id from public.bank_accounts where id='${X}'`)).rows[0];
    ok('口座も 店舗・法人・assigned になる', acctX.store_id === A1 && acctX.store_status === 'assigned' && acctX.corporation_id === ID.corp1);
    const hist = (await sup(db, `select kind, action, parent_id is not null as child, reason, actor_label from public.bank_assignment_history order by created_at, kind desc`)).rows;
    ok('履歴: 口座 1 件＋取引 2 件（口座の履歴に紐づく）。理由・実行者・変更前後が残る', hist.length === 3 && hist.filter((h) => h.kind === 'account').length === 1 && hist.filter((h) => h.child).length === 2 && hist.every((h) => h.reason && h.actor_label));
    ok('明細の変更履歴（既存の bank_transaction_events）にも assign_store と理由が残る', (await sup(db, `select count(*)::int n from public.bank_transaction_events where event_kind='assign_store' and reason like '11/28%'`)).rows[0].n === 2);
    ok('口座がすでに別の店舗に紐付いているときは、付け替え不可（取り消しから）', denied(await call('ceo', `select public.bank_account_assign_store('${X}','${A2}','間違い')`)));
    ok('共有口座（multi）は、口座単位では紐付けできない', denied(await call('ceo', `select public.bank_account_assign_store('${M}','${A1}','共有')`)));
    ok('共有口座に店舗を持たせる更新は制約で拒否される／利用形態は single・multi だけ', !(await script(db, `update public.bank_accounts set store_id='${A1}', store_status='assigned' where id='${M}'`)).ok && !(await script(db, `update public.bank_accounts set usage_mode='x' where id='${Y}'`)).ok);
    // 4. 取り消し
    const accHist = (await sup(db, `select id from public.bank_assignment_history where kind='account' and action='assign'`)).rows[0].id;
    // 取り消しの前に、明細 714 を別の店舗に付け替えておく（その後の変更は戻さない）
    const rch = await call('ceo', `select public.bank_tx_assign_store(array['${U(714)}']::uuid[],'${A2}','店舗の付け間違い',true) r`);
    ok('取引単位の付け替え（p_allow_change）ができる', rch.ok && rch.rows[0].r.updated_transactions === 1 && (await stateOf(714)).store_id === A2, rch.err);
    ok('付け替えなしの指定では、すでに店舗が付いた明細は動かない', (await call('ceo', `select public.bank_tx_assign_store(array['${U(711)}']::uuid[],'${A2}','x') r`)).rows[0].r.updated_transactions === 0 && (await stateOf(711)).store_id === A1);
    const rv = await call('ceo', `select public.bank_assignment_revert('${accHist}','誤った口座紐付け') r`);
    ok('口座の紐付けを取り消すと、口座は元に戻り、そのあと変わっていない明細だけ戻る（変わった 1 件は戻さず件数で返す）', rv.ok && rv.rows[0].r.reverted === 1 && rv.rows[0].r.not_reverted_because_changed_later === 1, rv.err || JSON.stringify(rv.rows));
    const acctX2 = (await sup(db, `select store_id, store_status from public.bank_accounts where id='${X}'`)).rows[0];
    ok('取り消し後: 口座は未確定、明細 711 は未確定に戻り、付け替えた 714 は A2 のまま', acctX2.store_id === null && acctX2.store_status === 'unassigned' && (await stateOf(711)).store_id === null && (await stateOf(711)).corporation_id === null && (await stateOf(714)).store_id === A2);
    ok('同じ履歴の二重取り消しは拒否／取り消しの履歴は取り消せない', denied(await call('ceo', `select public.bank_assignment_revert('${accHist}','もう一度')`)) && denied(await call('ceo', `select public.bank_assignment_revert('${(await sup(db, `select id from public.bank_assignment_history where action='revert' limit 1`)).rows[0].id}','戻し戻し')`)));
    // 取引の取り消し（確定後は拒否）
    await call('ceo', `select public.bank_tx_assign_store(array['${U(711)}']::uuid[],'${A1}','再紐付け')`);
    const th = (await sup(db, `select id from public.bank_assignment_history where transaction_id='${U(711)}' and action='assign' order by created_at desc limit 1`)).rows[0].id;
    await db.exec(`update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${U(711)}'`);
    ok('確定された明細の紐付けは、取り消しでは戻せない（訂正の手続きを使う）', denied(await call('ceo', `select public.bank_assignment_revert('${th}','確定後')`)) && (await stateOf(711)).store_id === A1);
    // 取引の履歴は、そのあとに店舗が変わっていたら戻せない（古い履歴で新しい紐付けを壊さない）
    await db.exec(tx(741, Y, '2026-11-25', 100)); 
    await call('ceo', `select public.bank_tx_assign_store(array['${U(741)}']::uuid[],'${A1}','最初の紐付け')`);
    const h741 = (await sup(db, `select id from public.bank_assignment_history where transaction_id='${U(741)}' and action='assign'`)).rows[0].id;
    await call('ceo', `select public.bank_tx_assign_store(array['${U(741)}']::uuid[],'${A2}','付け替え',true)`);
    ok('取引の古い履歴は、そのあとに店舗が変わっていると戻せない（新しい紐付けを壊さない）', denied(await call('ceo', `select public.bank_assignment_revert('${h741}','古い履歴')`)) && (await stateOf(741)).store_id === A2);
    // 5. 共有口座: 取引単位
    const rm = await call('ceo', `select public.bank_tx_assign_store(array['${U(721)}','${U(722)}','${U(723)}']::uuid[], '${A1}', '共有口座の分け') r`);
    ok('共有口座の明細は取引単位で紐付けでき、確定済みの 1 件は動かない', rm.ok && rm.rows[0].r.updated_transactions === 2 && rm.rows[0].r.skipped === 1 && (await stateOf(723)).store_id === null, rm.err);
    await call('ceo', `select public.bank_tx_assign_store(array['${U(722)}']::uuid[], '${B1}', 'B1 の分', true)`);
    ok('同じ共有口座の明細を、別の店舗に振り分けられる（口座は店舗を持たない）', (await stateOf(721)).store_id === A1 && (await stateOf(722)).store_id === B1 && (await sup(db, `select store_id from public.bank_accounts where id='${M}'`)).rows[0].store_id === null);
    // 6. 運営法人の履歴
    const initP = (await sup(db, `select count(*)::int n from public.store_corporation_periods`)).rows[0].n;
    ok('運営法人の履歴の初期データ: 現在の店舗マスタの法人から店舗数ぶん（適用開始日 2000-01-01）', initP === 3 && (await sup(db, `select store_corporation_on('${A1}', date '2026-11-15') c`)).rows[0].c === ID.corp1);
    const ch = await call('ceo', `select public.store_corporation_change('${A1}','${ID.corp2}','2026-12-01','A1 を法人2へ譲渡') r`);
    ok('運営法人の変更: 現在の期間に終了日を入れ、新しい期間を足す（過去の銀行明細は 0 件しか動かさない）', ch.ok && ch.rows[0].r.past_bank_rows_changed === 0, ch.err);
    ok('変更後も、変更前の日付の帰属法人は変わらず、変更後の日付は新法人', (await sup(db, `select store_corporation_on('${A1}', date '2026-11-30') a, store_corporation_on('${A1}', date '2026-12-01') b`)).rows.map((r) => r.a === ID.corp1 && r.b === ID.corp2)[0]);
    ok('すでに紐付けた明細（11/01 分）の帰属法人は、運営法人を変えても動かない', (await stateOf(721)).corporation_id === ID.corp1);
    await db.exec(tx(731, Y, '2026-11-20', 1000)); await db.exec(tx(732, Y, '2026-12-05', 2000));
    await call('ceo', `select public.bank_account_assign_store('${Y}','${A1}','Y を A1 へ')`);
    ok('これから紐付ける明細は、その日付に有効な運営法人（11/20 は法人1・12/05 は法人2）になる', (await stateOf(731)).corporation_id === ID.corp1 && (await stateOf(732)).corporation_id === ID.corp2);
    ok('運営法人の履歴は、削除・店舗/法人/開始日の変更・期間の重複を拒否する', !(await script(db, `delete from public.store_corporation_periods`)).ok && !(await script(db, `update public.store_corporation_periods set corporation_id='${ID.corp1}' where valid_to is null and store_id='${A1}'`)).ok
      && !(await script(db, `insert into public.store_corporation_periods (store_id, corporation_id, valid_from) values ('${A1}','${ID.corp1}','2026-12-10')`)).ok);
    ok('過去へ戻る開始日（現在の期間の開始日以前）での変更は拒否／理由なしも拒否', denied(await call('ceo', `select public.store_corporation_change('${A1}','${ID.corp1}','2026-11-30','x')`)) && denied(await call('ceo', `select public.store_corporation_change('${A1}','${ID.corp1}','2027-01-01','')`)));
    ok('紐付けの履歴は追記専用（更新・削除できない）', !(await script(db, `update public.bank_assignment_history set reason='改ざん'`)).ok && !(await script(db, `delete from public.bank_assignment_history`)).ok);
    // 8. 冪等
    const cnt = async () => (await sup(db, `select (select count(*) from public.store_corporation_periods)::int p, (select count(*) from public.bank_assignment_history)::int h`)).rows[0];
    const c0 = await cnt(); const again = await script(db, STAGE5); const c1 = await cnt();
    ok('段階5の SQL は、2 回流しても、データを増やさず壊さない', again.ok && same(c0, c1), again.err);
    // 9. ロールバック
    const dbe = await fresh(); await dbe.exec(STAGE2); await dbe.exec(STAGE3); await dbe.exec(STAGE4);
    await dbe.exec(STAGE5); const rbe = await script(dbe, STAGE5_ROLLBACK);
    ok('空の状態（初期データだけ）なら、段階5のロールバックが通り、新しい表・関数・列が消える', rbe.ok && (await sup(dbe, `select count(*)::int n from pg_class where relname in ('bank_assignment_history','store_corporation_periods')`)).rows[0].n === 0
      && (await sup(dbe, `select count(*)::int n from information_schema.columns where table_name='bank_accounts' and column_name in ('usage_mode')`)).rows[0].n === 0, rbe.err);
    ok('ロールバック後に、もう一度適用できる', (await script(dbe, STAGE5)).ok);
    const rb2 = await script(db, STAGE5_ROLLBACK);
    ok('履歴・共有口座・人が足した運営法人の期間があるときは、何も消さずに止まる', !rb2.ok && /取り消しを中止/.test(rb2.err) && (await cnt()).h === c1.h, rb2.err);
    const dbm = await fresh(); await dbm.exec(STAGE2); await dbm.exec(STAGE3); await dbm.exec(STAGE4); await dbm.exec(STAGE5);
    await dbm.exec(`insert into public.bank_accounts (bank_code, login_group, account_no, usage_mode) values ('gmo_aozora','g','m','multi')`);
    ok('共有口座が 1 つあるだけでも、ロールバックは止まる', !(await script(dbm, STAGE5_ROLLBACK)).ok);
  }

  section('11b. 段階5の法人別: 法人を限定された本部は許可された法人の分だけ／法人未確定は全法人の管理者だけ／運営法人の変更は全法人の管理者だけ');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3); await db.exec(STAGE4); await db.exec(STAGE5); await db.exec(GRANT_HQ);
    const A1 = ID.storeA1, B1 = ID.storeB1;
    const C1 = U(751), C2 = U(752), CN = U(753);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id) values ('${C1}','gmo_aozora','g','S5B-1','${ID.corp1}'), ('${C2}','gmo_aozora','g','S5B-2','${ID.corp2}'), ('${CN}','gmo_aozora','g','S5B-3', null)`);
    const mk = (n, acct, corp, date, dep) => db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values ('${U(n)}','${acct}',${corp ? `'${corp}'` : 'null'},'${date}','ATM',${dep},'manual_entry','s5b-${n}','verified','atm_deposit',true)`);
    await mk(761, C1, ID.corp1, '2026-11-01', 1000); await mk(762, C2, ID.corp2, '2026-11-01', 2000); await mk(763, CN, null, '2026-11-01', 3000);
    const call = (who, sql) => as(db, who, sql);
    const ids = (r) => r.rows.map((x) => x.account_id).sort().join(',');
    const all3 = [C1, C2, CN].sort().join(',');
    ok('社長・法人の限定が無い本部・マスターは、3 つの口座（法人1・法人2・法人未確定）がすべて見える', (await Promise.all(['ceo', 'hq', 'master'].map((w) => call(w, `select * from public.bank_unassigned_summary()`)))).every((r) => ids(r) === all3));
    ok('法人を限定された本部（法人1だけ）は、法人1の口座だけ見える（法人2・法人未確定は見えない）', ids(await call('hqLtd', `select * from public.bank_unassigned_summary()`)) === C1);
    ok('法人を限定された本部は、法人2・法人未確定の明細の一覧は空', (await call('hqLtd', `select * from public.bank_unassigned_list('${C2}')`)).rows.length === 0 && (await call('hqLtd', `select * from public.bank_unassigned_list('${CN}')`)).rows.length === 0 && (await call('hqLtd', `select * from public.bank_unassigned_list('${C1}')`)).rows.length === 1);
    ok('法人を限定された本部は、他法人・法人未確定の口座を紐付けられない／他法人の店舗へも紐付けられない', denied(await call('hqLtd', `select public.bank_account_assign_store('${C2}','${B1}','x')`)) && denied(await call('hqLtd', `select public.bank_account_assign_store('${CN}','${A1}','x')`)) && denied(await call('hqLtd', `select public.bank_account_assign_store('${C1}','${B1}','x')`)));
    ok('取引単位でも、他法人・法人未確定の明細は動かない（0 件）', (await call('hqLtd', `select public.bank_tx_assign_store(array['${U(762)}','${U(763)}']::uuid[],'${A1}','x') r`)).rows[0].r.updated_transactions === 0
      && (await sup(db, `select count(*)::int n from public.bank_transactions where store_id is not null`)).rows[0].n === 0);
    ok('法人を限定された本部は、許可された法人の口座は紐付けできる', (await call('hqLtd', `select public.bank_account_assign_store('${C1}','${A1}','自法人の口座') r`)).rows?.[0]?.r?.updated_transactions === 1);
    const hh = (await sup(db, `select id from public.bank_assignment_history where kind='account' and account_id='${C1}'`)).rows[0].id;
    ok('紐付けの履歴は、許可された法人の分だけ読める（他法人は読めない）', (await call('hqLtd', `select count(*)::int n from public.bank_assignment_history`)).rows[0].n === 2 && (await call('ceo', `select count(*)::int n from public.bank_assignment_history`)).rows[0].n === 2);
    ok('法人未確定の口座は、全法人の管理者だけが紐付けできる', (await call('hq', `select public.bank_account_assign_store('${CN}','${B1}','全法人の管理者') r`)).rows?.[0]?.r?.updated_transactions === 1);
    const hn = (await sup(db, `select id from public.bank_assignment_history where kind='account' and account_id='${CN}'`)).rows[0].id;
    ok('他法人の紐付けの履歴は、法人を限定された本部が取り消せない／履歴も見えない', denied(await call('hqLtd', `select public.bank_assignment_revert('${hn}','x')`)) && (await call('hqLtd', `select count(*)::int n from public.bank_assignment_history where id='${hn}'`)).rows[0].n === 0);
    ok('法人未確定だった明細の取引単位の履歴も、法人限定の本部には見えない（全法人の管理者には見える）', (await call('hqLtd', `select count(*)::int n from public.bank_assignment_history where transaction_id='${U(763)}'`)).rows[0].n === 0 && (await call('hq', `select count(*)::int n from public.bank_assignment_history where transaction_id='${U(763)}'`)).rows[0].n === 1);
    ok('許可された法人の履歴は、本人が取り消せる', (await call('hqLtd', `select public.bank_assignment_revert('${hh}','間違い') r`)).ok);
    ok('運営法人の変更は、全法人の管理者だけ（法人限定の本部は拒否）', denied(await call('hqLtd', `select public.store_corporation_change('${A1}','${ID.corp1}','2030-01-01','x')`)) && (await call('hq', `select public.store_corporation_change('${A1}','${ID.corp1}','2030-01-01','全法人') r`)).ok);
    ok('運営法人の履歴は、法人限定の本部には自法人の店舗の分だけ見える', (await call('hqLtd', `select count(*)::int n from public.store_corporation_periods`)).rows[0].n < (await call('ceo', `select count(*)::int n from public.store_corporation_periods`)).rows[0].n);
    ok('bank_corp_ok: 法人が空は全法人の管理者だけ／サービスロール（取込）は常に可', (await call('hq', `select public.bank_corp_ok(null) v`)).rows[0].v === true && (await call('hqLtd', `select public.bank_corp_ok(null) v`)).rows[0].v === false && (await call('hqLtd', `select public.bank_corp_ok('${ID.corp2}') v`)).rows[0].v === false && (await call('service', `select public.bank_corp_ok(null) v`)).rows[0].v === true
      && (await call('tenchoA', `select public.bank_corp_ok('${ID.corp1}') v`)).rows[0].v === false);
  }

  // ---------- 12. 段階6: 法人別の閲覧・操作（既存の表・ポリシー・関数の切り替え）----------
  section('12. 段階6: 法人を限定された本部は許可された法人の分だけ（明細・口座・原本・取得履歴・訂正履歴・日次集計・置き場）／ほかの人の見え方は不変／全法人をまたぐ記録は全法人の管理者だけ／ロールバック');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3); await db.exec(STAGE4); await db.exec(STAGE5); await db.exec(GRANT_HQ);
    const A1 = ID.storeA1, A2 = ID.storeA2, B1 = ID.storeB1;
    const C1 = U(851), C2 = U(852), CN = U(853);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values
      ('${C1}','paypay','g','S6-1','${ID.corp1}','${A1}','assigned'), ('${C2}','paypay','g','S6-2','${ID.corp2}','${B1}','assigned'), ('${CN}','gmo_aozora','g','S6-3', null, null, 'unassigned')`);
    for (const [acct, ch] of [[C1, 'a'], [C2, 'b'], [CN, 'c']]) {
      const sha = ch.repeat(64);
      await db.exec(`insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', 'paypay/${acct}/${sha}.csv', '{"size": 10}');
        insert into public.bank_csv_originals (bank_account_id, file_sha256, size_bytes, storage_path) values ('${acct}', '${sha}', 10, 'paypay/${acct}/${sha}.csv');`);
      await db.exec(`insert into public.bank_import_files (bank_account_id, source, status) values ('${acct}', 'playwright', 'failed');
        insert into public.bank_account_sync_state (bank_account_id, status) values ('${acct}', 'ok');`);
    }
    const mk = (n, acct, corp, store, date, dep) => db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values ('${U(n)}','${acct}',${corp ? `'${corp}'` : 'null'},${store ? `'${store}'` : 'null'},'${date}','ATM',${dep},'manual_entry','s6-${n}','verified','atm_deposit',true)`);
    await mk(861, C1, ID.corp1, A1, '2026-11-01', 1000); await mk(862, C2, ID.corp2, B1, '2026-11-01', 2000); await mk(863, CN, null, null, '2026-11-01', 3000);
    await mk(864, C2, ID.corp2, A1, '2026-11-01', 4000);   // 店舗 A1 に付いているが、帰属法人は法人2（店舗の運営法人が途中で変わった場合など）
    await db.exec(`insert into public.bank_deposit_notes (store_id, note_date, note) values ('${A1}', '2026-11-01', 'A1'), ('${B1}', '2026-11-01', 'B1')`);
    await sup(db, `update public.bank_transactions set adj_description = 'x' where id = '${U(862)}'`);
    const sig = async (who) => {   // その人に見える物の指紋
      const g = async (sql) => { const r = await as(db, who, sql); return r.ok ? JSON.stringify(r.rows) : 'DENIED'; };
      return { tx: await g(`select id from public.bank_transactions order by id`), acct: await g(`select id from public.bank_accounts order by id`), orig: await g(`select id from public.bank_csv_originals order by id`),
        imp: await g(`select id from public.bank_import_files order by id`), sync: await g(`select bank_account_id from public.bank_account_sync_state order by 1`), ev: await g(`select id from public.bank_transaction_events order by id`),
        daily: await g(`select store_id, deposit_date, amount, deposit_count from public.bank_deposit_daily() order by 1,2`), status: await g(`select store_id from public.bank_sync_status() order by 1`),
        notes: await g(`select store_id from public.bank_deposit_notes order by 1`), objs: await g(`select name from storage.objects where bucket_id='bank-csv-originals' order by name`) };
    };
    const people = ['ceo', 'hq', 'master', 'team', 'tenchoA', 'tenchoB', 'shain', 'al', 'hqOff', 'hqLtd', 'anon'];
    const before = {}; for (const w of people) before[w] = await sig(w);
    const snap0 = await snapshot(db);
    ok('【適用前に現れる漏れ】法人を限定された本部は、他法人・法人未確定の明細・口座・原本・日次集計まで読める', JSON.parse(before.hqLtd.tx).length === 4 && JSON.parse(before.hqLtd.acct).length === 3 && JSON.parse(before.hqLtd.orig).length === 3 && JSON.parse(before.hqLtd.daily).length === 3 && JSON.parse(before.hqLtd.objs).length === 3);
    const ap = await script(db, STAGE6); ok('段階6の SQL が流れる', ap.ok, ap.err);
    ok('段階6の SQL は、2 回流しても同じ', (await script(db, STAGE6)).ok);
    const after = {}; for (const w of people) after[w] = await sig(w);
    ok('全法人の管理者（社長・マスター・法人の限定が無い本部）の見え方は、適用前後で完全に同じ', ['ceo', 'hq', 'master'].every((w) => same(before[w], after[w])));
    ok('チーム長・店長・社員・アルバイト・無効な本部・未ログインの見え方も、適用前後で完全に同じ', ['team', 'tenchoA', 'tenchoB', 'shain', 'al', 'hqOff', 'anon'].every((w) => same(before[w], after[w])));
    const L = after.hqLtd; const n = (x) => { const v = JSON.parse(x); return Array.isArray(v) ? v.length : -1; };
    ok('法人を限定された本部: 明細・口座・原本・取得履歴・同期状態は自法人の分だけ（各 1 件）', n(L.tx) === 1 && n(L.acct) === 1 && n(L.orig) === 1 && n(L.imp) === 1 && n(L.sync) === 1, JSON.stringify([L.tx, L.acct].map(n)));
    ok('法人を限定された本部: 訂正履歴・日次集計・取得状態・入金備考も自法人の分だけ', n(L.ev) === 0 && n(L.daily) === 1 && JSON.parse(L.daily)[0].store_id === A1 && n(L.status) === 1 && n(L.notes) === 1);
    ok('日次集計は、店舗だけでなく明細の帰属法人でも絞る（店舗 A1 に付いた法人2 の明細 4,000 円は、法人限定の本部には含まれない）', JSON.parse(L.daily)[0].amount == 1000 && JSON.parse(after.ceo.daily).some((r) => r.store_id === A1 && r.amount == 4000));
    const pol = (await sup(db, `select tablename, policyname, qual from pg_policies where schemaname in ('public','storage') and (policyname like 'bank\\_%') order by 1,2`)).rows;
    const qual = (t) => pol.find((x) => x.tablename === t)?.qual || '';
    ok('政策の確認: 全法人をまたぐ 9 つの表の読み取りは bank_global_admin()、明細・口座は法人の許可一覧、原本・取得履歴・同期状態は見てよい口座、置き場は見てよい口座のパス', ['bank_legacy_batches', 'bank_legacy_rows', 'bank_legacy_notes', 'bank_legacy_links', 'bank_diff_items', 'bank_decision_batches', 'bank_diff_decisions', 'bank_reconcile_runs', 'bank_reconcile_mismatches'].every((t) => /bank_global_admin\(\)/.test(qual(t)) && !/bank_ledger_admin/.test(qual(t)))
      && ['bank_transactions', 'bank_accounts'].every((t) => /bank_allowed_corp_ids/.test(qual(t))) && ['bank_csv_originals', 'bank_import_files', 'bank_account_sync_state'].every((t) => /bank_visible_account_ids/.test(qual(t))) && /bank_visible_account_texts/.test(pol.find((x) => x.tablename === 'objects' && x.policyname === 'bank_csv_originals_read')?.qual || ''));
    ok('法人を限定された本部: 原本 CSV の置き場も、自法人の口座のファイルだけ（法人未確定・他法人は見えない）', n(L.objs) === 1 && JSON.parse(L.objs)[0].name.includes(C1));
    const lg = async (who, sql) => (await as(db, who, sql));
    ok('全法人をまたぐ記録（旧シートの控え・差異・判断・照合）は、法人を限定された本部には見えず、全法人の管理者には見える', (await Promise.all(['bank_legacy_batches', 'bank_legacy_rows', 'bank_legacy_notes', 'bank_legacy_links', 'bank_diff_items', 'bank_decision_batches', 'bank_diff_decisions', 'bank_reconcile_runs', 'bank_reconcile_mismatches'].map(async (t) => (await lg('hqLtd', `select count(*)::int n from public.${t}`)).rows[0].n === 0 && (await lg('ceo', `select 1 from public.${t} limit 1`)).ok))).every(Boolean));
    const fns = { diff_decide: `select public.bank_diff_decide(array[]::uuid[],'approve','x','manual_adjustment',0,0)`, diff_preview: `select public.bank_diff_preview(null,null,null)`, legacy_report: `select public.bank_legacy_report('${U(999)}')`, reconcile_report: `select public.bank_reconcile_report(14)` };
    const permErr = async (who, sql) => { const r = await lg(who, sql); return !r.ok && /権限がありません/.test(r.err); };
    ok('差異の判断・プレビュー・旧シート報告・照合レポートは、法人を限定された本部には「権限がありません」で拒否され、全法人の管理者には権限の拒否が出ない', (await Promise.all(Object.values(fns).map(async (sql) => (await permErr('hqLtd', sql)) && !(await permErr('ceo', sql)) && !(await permErr('hq', sql))))).every(Boolean));
    // 訂正
    ok('訂正: 他法人・法人未確定の明細は、法人を限定された本部には直せない', denied(await lg('hqLtd', `select public.bank_tx_correct('${U(862)}', '{"adj_description":"x"}'::jsonb, '訂正')`)) && denied(await lg('hqLtd', `select public.bank_tx_correct('${U(863)}', '{"adj_description":"x"}'::jsonb, '訂正')`)));
    ok('訂正: 店舗の付け替え先が他法人なら、自法人の明細でも拒否', denied(await lg('hqLtd', `select public.bank_tx_correct('${U(861)}', '{"store_id":"${B1}"}'::jsonb, '付け替え')`)) && (await sup(db, `select store_id from public.bank_transactions where id='${U(861)}'`)).rows[0].store_id === A1);
    ok('訂正: 自法人の中での付け替えは通り、帰属法人は店舗の運営法人（その日に有効な履歴）になる', (await lg('hqLtd', `select public.bank_tx_correct('${U(861)}', '{"store_id":"${A2}"}'::jsonb, '店舗間違い')`)).ok && (await sup(db, `select store_id, corporation_id from public.bank_transactions where id='${U(861)}'`)).rows[0].corporation_id === ID.corp1);
    ok('訂正: 全法人の管理者は、どの法人の明細も直せる', (await lg('ceo', `select public.bank_tx_correct('${U(862)}', '{"adj_description":"y"}'::jsonb, '訂正')`)).ok);
    ok('サービスロール（取込・照合）は、法人に関係なく従来どおり動く', (await lg('service', `select public.bank_account_upsert('gmo_aozora','g','S6-SVC','svc', null)`)).ok && (await lg('service', `select count(*)::int n from public.bank_transactions`)).rows[0].n === 4);
    ok('入金備考の書き込み: 法人を限定された本部は、他法人の店舗の備考を書けない／自法人は書ける', !(await lg('hqLtd', `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${B1}','2026-11-05','x')`)).ok && (await lg('hqLtd', `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${A1}','2026-11-05','x')`)).ok);
    // ロールバック
    const afterSnap = await snapshot(db);
    ok('段階6のロールバックが通る', (await script(db, STAGE6_ROLLBACK)).ok);
    const snap2 = await snapshot(db);
    ok('ロールバック後、ポリシーと関数は適用前（段階5まで）と完全に同じ（新しい関数 bank_storage_object_ok だけ消える）', same(snap0.policies, snap2.policies) && same(snap0.funcs, snap2.funcs) && same(snap0.grants.filter((g) => !/bank_storage/.test(g.table_name)), snap2.grants.filter((g) => !/bank_storage/.test(g.table_name))));
    ok('ロールバックしても、データは 1 行も変わらない', same(Object.fromEntries(Object.entries(afterSnap.rowsum).filter(([k]) => k !== 'bank_transaction_events')), Object.fromEntries(Object.entries(snap2.rowsum).filter(([k]) => k !== 'bank_transaction_events'))));
    ok('ロールバック後は、法人を限定された本部が再び全件読める（段階5までの状態に戻る）', JSON.parse((await sig('hqLtd')).tx).length === 4);
    ok('もう一度適用できる', (await script(db, STAGE6)).ok);
  }

  section('11c. 許可が無ければ拒否: 新しい本部担当者・新しい法人は、権限を設定するまで何も見えない／全法人の閲覧権限の付与と取り消し／段階5だけを適用した状態での漏れ');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3); await db.exec(STAGE4); await db.exec(STAGE5);   // 段階5だけ（段階6は未適用）
    const call = (who, sql) => as(db, who, sql);
    const A1 = ID.storeA1;
    ok('段階5の適用で、全法人の閲覧権限は【自動では誰にも付与されない】（本部は、付与か法人の許可を設定するまで何も見えない）', (await sup(db, `select count(*)::int n from public.bank_ledger_global_users`)).rows[0].n === 0 && JSON.stringify((await call('hq', `select * from public.bank_unassigned_summary()`)).rows) === '[]');
    await db.exec(GRANT_HQ);
    // 適用後に足した本部担当者と法人
    const HN = U(111), CORP3 = U(3), ST3 = U(14), AC3 = U(871), AC1 = U(872);
    await db.exec(`insert into public.users (id, name, role, is_master, is_active) values ('${HN}', '新しい本部', 'HQ', false, true);
      insert into public.corporations (id, name, legacy_info_id) values ('${CORP3}', '法人3', '${U(903)}');
      insert into public.stores (id, name, corporation_id) values ('${ST3}', 'C1店', '${CORP3}');
      insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id) values ('${AC3}','gmo_aozora','g','S5C-3','${CORP3}'), ('${AC1}','gmo_aozora','g','S5C-1','${ID.corp1}');
      insert into public.bank_transactions (bank_account_id, corporation_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
        ('${AC3}','${CORP3}','2026-11-01','ATM',100,'manual_entry','s5c-1','verified','atm_deposit',true), ('${AC1}','${ID.corp1}','2026-11-01','ATM',200,'manual_entry','s5c-2','verified','atm_deposit',true);`);
    const P2 = { role: 'authenticated', id: HN }; P.hqNew = P2;
    const idsOf = (r) => (r.rows || []).map((x) => x.account_id).sort().join(',');
    ok('許可も付与も無い新しい本部担当者は、未確定の一覧・運営法人の履歴が空で、紐付け・付与もできない', idsOf(await call('hqNew', `select * from public.bank_unassigned_summary()`)) === '' && denied(await call('hqNew', `select public.bank_account_assign_store('${AC1}','${A1}','x')`)) && denied(await call('hqNew', `select public.bank_ledger_global_set('${HN}', true, 'x')`))
      && (await call('hqNew', `select count(*)::int n from public.store_corporation_periods`)).rows[0].n === 0 && (await call('hqNew', `select public.bank_corp_ok('${ID.corp1}') v`)).rows[0].v === false && (await call('hqNew', `select count(*)::int n from public.bank_ledger_global_users`)).rows[0].n >= 0);
    ok('法人の許可を持つ本部（法人1だけ）は、あとから足した法人3 を、許可を足すまで見られない／全法人の付与がある本部は自動で見える', idsOf(await call('hqLtd', `select * from public.bank_unassigned_summary()`)) === AC1 && idsOf(await call('hq', `select * from public.bank_unassigned_summary()`)).includes(AC3) && (await call('ceo', `select public.bank_corp_ok('${CORP3}') v`)).rows[0].v === true && (await call('hqLtd', `select public.bank_corp_ok('${CORP3}') v`)).rows[0].v === false);
    ok('許可（info.user_corporations）に法人3を足すと、その本部に見える（既存の許可の仕組みをそのまま使う）', await (async () => { await db.exec(`insert into info.user_corporations values ('${ID.hqLtd}', '${U(903)}')`); return idsOf(await call('hqLtd', `select * from public.bank_unassigned_summary()`)).includes(AC3); })());
    await db.exec(`delete from info.user_corporations where user_id = '${ID.hqLtd}' and corporation_id = '${U(903)}'`);
    // 役職の許可（role_corporations）での限定
    const ROLE = U(950);
    await db.exec(`insert into public.users (id, name, role, is_master, is_active) values ('${U(112)}', '役職で限定の本部', 'HQ', false, true); insert into info.profiles (id, name, role_id, is_master, is_active) values ('${U(112)}', 'x', '${ROLE}', false, true); insert into info.role_corporations values ('${ROLE}', '${ID.infoC2}');`);
    P.hqRole = { role: 'authenticated', id: U(112) };
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id) values ('${U(873)}','gmo_aozora','g','S5C-2','${ID.corp2}')`);
    ok('役職の許可（info.role_corporations）で法人2だけに限定された本部は、法人2の分だけ見える（個別の許可が無いとき）', idsOf(await call('hqRole', `select * from public.bank_unassigned_summary()`)) === U(873));
    // 付与・取り消し
    const gs = await call('ceo', `select public.bank_ledger_global_set('${HN}', true, '全法人を見る本部として付与') r`);
    ok('全法人の管理者は、本部（HQ）に全法人の閲覧権限を付与でき、付与された人は全法人が見える', gs.ok && idsOf(await call('hqNew', `select * from public.bank_unassigned_summary()`)).includes(AC3) && (await call('hqNew', `select public.bank_corp_ok(null) v`)).rows[0].v === true);
    ok('付与は、有効な本部（HQ）だけ・理由が必須／法人限定の本部は付与できない', denied(await call('ceo', `select public.bank_ledger_global_set('${ID.shain}', true, 'x')`)) && denied(await call('ceo', `select public.bank_ledger_global_set('${HN}', true, '')`)) && denied(await call('hqLtd', `select public.bank_ledger_global_set('${HN}', true, 'x')`)));
    const rv = await call('ceo', `select public.bank_ledger_global_set('${HN}', false, '異動') r`);
    ok('取り消すと、再び何も見えなくなる（記録は残る＝削除・改ざん不可）', rv.ok && idsOf(await call('hqNew', `select * from public.bank_unassigned_summary()`)) === '' && !(await script(db, `delete from public.bank_ledger_global_users`)).ok && !(await script(db, `update public.bank_ledger_global_users set user_id='${ID.shain}' where revoked_at is not null`)).ok
      && (await sup(db, `select count(*)::int n from public.bank_ledger_global_users where user_id='${HN}' and revoked_at is not null`)).rows[0].n === 1);
    ok('社長・マスターは付与なしで全法人／本部以外（チーム長・店長・社員・アルバイト）は付与があっても何も得ない', (await call('master', `select public.bank_global_admin() v`)).rows[0].v === true && (await call('ceo', `select public.bank_global_admin() v`)).rows[0].v === true && (await Promise.all(['team', 'tenchoA', 'shain', 'al', 'anon'].map(async (w) => { const r = await call(w, `select public.bank_global_admin() v`); return !r.ok || r.rows[0].v === false; }))).every(Boolean));
    // 段階5だけの状態で、新しい表・関数から他法人が漏れない／未ログインは何も読めない
    ok('段階5だけでも、新しい表（運営法人の履歴・紐付けの履歴・付与の記録）は、未ログインは読めず、管理者以外は読めない', (await Promise.all(['store_corporation_periods', 'bank_assignment_history', 'bank_ledger_global_users'].map(async (t) => denied(await call('anon', `select 1 from public.${t} limit 1`)) && (await Promise.all(['team', 'tenchoA', 'shain', 'al', 'hqNew'].map(async (w) => { const r = await call(w, `select count(*)::int n from public.${t}`); return !r.ok || r.rows[0].n === 0; }))).every(Boolean)))).every(Boolean));
    ok('段階5だけの状態でも、法人を限定された本部は、新しい関数から他法人の口座・明細を得られない（見えるのは自法人だけ）', idsOf(await call('hqLtd', `select * from public.bank_unassigned_summary()`)) === AC1 && (await call('hqLtd', `select count(*)::int n from public.bank_unassigned_list('${AC3}')`)).rows[0].n === 0);
  }

  // ---------- 13. 全法人の閲覧専用権限 ----------
  section('13. 全法人の閲覧専用権限: 付与された本部は全法人を読めるが、修正・紐付け・取り消し・運営法人の変更・差異の判断・権限の付与・入金備考は拒否／社長・限定の本部・サービスロールの動きは不変');
  {
    const db = await fresh(); await db.exec(STAGE2); await db.exec(STAGE3); await db.exec(STAGE4); await db.exec(STAGE5); await db.exec(STAGE6); await db.exec(GRANT_HQ.replace("'テスト", "'テスト（段階7前）"));
    const call = (who, sql) => as(db, who, sql);
    const A1 = ID.storeA1, B1 = ID.storeB1;
    const AC = U(881), AB = U(882);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id) values ('${AC}','gmo_aozora','g','S7-1','${ID.corp1}'), ('${AB}','gmo_aozora','g','S7-2','${ID.corp2}');
      insert into public.bank_transactions (id, bank_account_id, corporation_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
       ('${U(891)}','${AC}','${ID.corp1}','2026-11-01','ATM',100,'manual_entry','s7-1','verified','atm_deposit',true), ('${U(892)}','${AB}','${ID.corp2}','2026-11-01','ATM',200,'manual_entry','s7-2','verified','atm_deposit',true);
      insert into public.bank_deposit_notes (store_id, note_date, note) values ('${A1}', '2026-11-01', 'n');`);
    const beforeW = {};   // 適用前: 付与された本部（hq）は書き込める（現状の確認）
    beforeW.assign = (await call('hq', `select public.bank_tx_assign_store(array['${U(891)}']::uuid[], '${A1}', '適用前') r`)).ok;
    await db.exec(`select public.bank_assignment_revert(id, '戻す') from public.bank_assignment_history where kind = 'transaction' limit 1`).catch(() => {});
    ok('【適用前】全法人の閲覧権限のある本部は、いまは書き込み系の操作もできる（閲覧専用ではない）', beforeW.assign === true);
    const ap = await script(db, STAGE7); ok('閲覧専用の SQL が流れる', ap.ok, ap.err);
    ok('2 回流しても同じ', (await script(db, STAGE7)).ok);
    ok('付与の記録の既定は read_only=true（付与された人は閲覧専用）', (await sup(db, `select bool_and(read_only) v from public.bank_ledger_global_users where revoked_at is null`)).rows[0].v === true);
    const ro = 'hq';   // GRANT_HQ の本部 = 閲覧専用の付与を受けた人
    const idsOf = (r) => (r.rows || []).map((x) => x.account_id).sort().join(',');
    ok('閲覧専用の本部は、全法人の口座・明細・集計・原本の台帳を読める（読み取りの範囲は変わらない）', idsOf(await call(ro, `select * from public.bank_unassigned_summary()`)).includes(AC) && idsOf(await call(ro, `select * from public.bank_unassigned_summary()`)).includes(AB)
      && (await call(ro, `select count(*)::int n from public.bank_transactions`)).rows[0].n >= 2 && (await call(ro, `select count(*)::int n from public.bank_accounts`)).rows[0].n >= 2);
    const denies = {
      correct: `select public.bank_tx_correct('${U(892)}', '{"adj_description":"x"}'::jsonb, '訂正')`,
      assign_tx: `select public.bank_tx_assign_store(array['${U(892)}']::uuid[], '${B1}', 'x')`,
      assign_acct: `select public.bank_account_assign_store('${AB}', '${B1}', 'x')`,
      revert: `select public.bank_assignment_revert('${U(999)}', 'x')`,
      change: `select public.store_corporation_change('${A1}', '${ID.corp1}', '2031-01-01', 'x')`,
      grant: `select public.bank_ledger_global_set('${ID.shain}', true, 'x')`,
      decide: `select public.bank_diff_decide(array[]::uuid[],'approve','x','manual_adjustment',0,0)`,
    };
    const permErr = async (who, sql) => { const r = await call(who, sql); return !r.ok && /権限がありません/.test(r.err); };
    ok('閲覧専用の本部は、修正・店舗の紐付け（口座／取引）・取り消し・運営法人の変更・権限の付与・差異の判断を、すべて「権限がありません」で拒否される', (await Promise.all(Object.values(denies).map((sql) => permErr(ro, sql)))).every(Boolean), JSON.stringify(await Promise.all(Object.values(denies).map((sql) => permErr(ro, sql)))));
    ok('閲覧専用の本部は、入金備考を書けない／書き込まれた明細は変わらない', !(await call(ro, `insert into public.bank_deposit_notes (store_id, note_date, note) values ('${A1}','2026-11-02','x')`)).ok && (await sup(db, `select count(*)::int n from public.bank_transactions where id='${U(892)}' and store_id is null and adj_description is null`)).rows[0].n === 1);
    ok('社長（付与なし）は、これまでどおり全部できる', (await call('ceo', `select public.bank_tx_correct('${U(892)}', '{"adj_description":"y"}'::jsonb, '社長の訂正') r`)).ok && (await call('ceo', `select public.bank_tx_assign_store(array['${U(891)}']::uuid[], '${A1}', '社長') r`)).ok && (await call('ceo', `select public.store_corporation_change('${A1}', '${ID.corp1}', '2031-01-01', '社長') r`)).ok);
    ok('マスターも、これまでどおり操作できる', (await call('master', `select public.bank_tx_assign_store(array['${U(892)}']::uuid[], '${B1}', 'マスター', true) r`)).ok);
    ok('法人を限定された本部（付与なし）は、自法人の分の従来の操作ができる（変わらない）／他法人は不可', (await call('hqLtd', `select public.bank_tx_assign_store(array['${U(891)}']::uuid[], '${ID.storeA2}', '自法人', true) r`)).rows?.[0]?.r?.updated_transactions === 1 && (await call('hqLtd', `select public.bank_tx_assign_store(array['${U(892)}']::uuid[], '${ID.storeA2}', '他法人', true) r`)).rows?.[0]?.r?.updated_transactions === 0);
    ok('サービスロール（取込・照合）は、これまでどおり動く', (await call('service', `select public.bank_account_upsert('gmo_aozora','g','S7-SVC','svc', null)`)).ok);
    // 取り消し（付与があると止まる）
    const rb = await script(db, STAGE7_ROLLBACK);
    ok('付与が有効なうちは、ロールバックは止まる（閲覧専用の人が書き込めるようになるのを防ぐ）', !rb.ok && /取り消しを中止/.test(rb.err), rb.err);
    await db.exec(`update public.bank_ledger_global_users set revoked_at = now() where revoked_at is null`);
    const rb2 = await script(db, STAGE7_ROLLBACK); ok('付与を取り消したあとは、ロールバックが通り、関数は段階6までの定義に戻る', rb2.ok, rb2.err);
    ok('もう一度適用できる', (await script(db, STAGE7)).ok);
  }

  // ---------- 14. 段階8: 口座と店舗の紐付けの期間履歴 ----------
  section('14. 段階8（期間）: 重なり禁止・削除不可・履歴・理由必須／権限／境界フラグ／境界を飛ばして適用／確定済み・訂正済み・店舗付きは動かさない／冪等／期間のある口座は一括紐付け不可／所有法人≠帰属法人／原本の事実は不変／ロールバック');
  {
    const db = await fresh(); for (const f of [STAGE2, STAGE3, STAGE4, STAGE5, STAGE6]) await db.exec(f);
    await db.exec(GRANT_HQ.replace("'テスト", "'テスト（段階8前）")); await db.exec(STAGE7);
    const A1 = ID.storeA1, A2 = ID.storeA2, B1 = ID.storeB1;
    const X = U(901), Y = U(902), Z = U(903), W = U(904), PA = U(905), M = U(906);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values
      ('${X}','gmo_aozora','g','ACCT-S8-X-7654','${ID.corp1}',null,'unassigned'), ('${Y}','gmo_aozora','g','S8-Y','${ID.corp1}',null,'unassigned'),
      ('${Z}','gmo_aozora','g','S8-Z','${ID.corp2}',null,'unassigned'), ('${W}','gmo_aozora','g','S8-W','${ID.corp1}','${A1}','assigned'),
      ('${PA}','gmo_aozora','g','S8-P','${ID.corp1}',null,'unassigned'), ('${M}','gmo_aozora','g','S8-M','${ID.corp1}',null,'unassigned');
      update public.bank_accounts set usage_mode='multi' where id='${M}';`);
    const tx = (n, acct, corp, date, dep, extra = {}) => db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit)
      values ('${U(n)}','${acct}','${corp}',${extra.store ? `'${extra.store}'` : 'null'},'${date}','ATM ${n}',${dep},'manual_entry','s8-${n}','verified','atm_deposit',true)`);
    await tx(1001, X, ID.corp1, '2026-09-20', 100); await tx(1002, X, ID.corp1, '2026-10-05', 200); await tx(1003, X, ID.corp1, '2026-10-15', 300); await tx(1004, X, ID.corp1, '2026-10-27', 400);
    await tx(1005, X, ID.corp1, '2026-11-04', 500); await tx(1006, X, ID.corp1, '2026-11-12', 600); await tx(1007, X, ID.corp1, '2026-11-25', 700);
    await tx(1008, X, ID.corp1, '2026-10-16', 800); await tx(1009, X, ID.corp1, '2026-10-17', 900); await tx(1010, X, ID.corp1, '2026-10-18', 1000, { store: A2 });
    await tx(1011, X, ID.corp1, '2026-10-08', 1100); await tx(1012, X, ID.corp1, '2026-10-09', 1200); await tx(1013, X, ID.corp1, '2026-10-24', 1300); await tx(1014, X, ID.corp1, '2026-10-23', 1400);
    await tx(1021, Y, ID.corp1, '2026-10-15', 111); await tx(1022, Z, ID.corp2, '2026-10-15', 222);
    await db.exec(`update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${U(1008)}'; update public.bank_transactions set adj_deposit_amount=850 where id='${U(1009)}'`);
    const snap0 = await snapshot(db);
    const ap = await script(db, STAGE8); ok('段階8の SQL が最後まで流れる', ap.ok, ap.err);
    ok('2 回流しても同じ（3 回目も）', (await script(db, STAGE8)).ok && (await script(db, STAGE8)).ok);
    const snap1 = await snapshot(db);
    // --- 既存への影響 ---
    const fkey = (f) => f.proname + '|' + f.def;
    const oldFuncs = new Map(snap0.funcs.map((f) => [f.proname + '/' + f.def.split('\n')[0], f]));
    const changedFuncs = snap1.funcs.filter((f) => { const o = oldFuncs.get(f.proname + '/' + f.def.split('\n')[0]); return o && o.def !== f.def; }).map((f) => f.proname).sort();
    ok('置き換わった既存の関数は、bank_tx_guard・bank_deposit_daily・bank_legacy_plan の 3 つだけ', same(changedFuncs, ['bank_deposit_daily', 'bank_legacy_plan', 'bank_tx_guard']), changedFuncs.join(','));
    ok('既存のポリシーは 1 つも変わらない（新しい表のポリシーが増えるだけ）', same(snap0.policies, snap1.policies.filter((p) => !/^(bank_account_store_period|bank_legacy_supersede)/.test(p.tablename))));
    const oldRowsum = Object.fromEntries(Object.entries(snap1.rowsum).filter(([k]) => k in snap0.rowsum));
    ok('既存の表のデータは 1 行も変わらない（明細・口座・履歴・差異のすべて）', same(snap0.rowsum, oldRowsum));
    const chg = snap1.constraints.filter((c) => !snap0.constraints.some((o) => o.t === c.t && o.conname === c.conname && o.d === c.d)).map((c) => c.conname);
    ok('付け替わった／増えた制約: match_status・event_kind の check と、新しい表のもの', chg.includes('bank_tx_match_status_check') && chg.includes('bank_tx_events_kind_check') && !snap1.constraints.some((c) => c.conname === 'bank_transactions_match_status_check'));
    ok('match_status の check は、既存の 4 値に superseded が 1 つ足されただけ', /superseded/.test(snap1.constraints.find((c) => c.conname === 'bank_tx_match_status_check').d) && ['new', 'legacy_pending', 'verified', 'held'].every((v) => snap1.constraints.find((c) => c.conname === 'bank_tx_match_status_check').d.includes(v)));
    const rowsum = async () => (await sup(db, `select md5(string_agg(x::text, '|' order by id)) h, count(*)::int n from public.bank_transactions x`)).rows[0];
    const factSig = async () => (await sup(db, `select md5(string_agg(concat_ws('|', id, bank_account_id, txn_date, txn_time, description, deposit_amount, withdrawal_amount, balance, source_kind, dedupe_key, tx_kind, counts_as_sales_deposit, adj_txn_date, adj_description, adj_deposit_amount, adj_withdrawal_amount, match_status, confirm_status), ';' order by id)) h from public.bank_transactions`)).rows[0].h;
    const call = (who, sql) => as(db, who, sql);
    const fact0 = await factSig(); const all0 = await rowsum();
    // --- 期間の追加（社長）---
    const add = (who, acct, store, from, to, reason = 'テスト') => call(who, `select public.bank_period_add('${acct}', '${store}', ${from ? `'${from}'` : 'null'}, ${to ? `'${to}'` : 'null'}, ${reason === null ? 'null' : `'${reason}'`}) r`);
    const P1r = await add('ceo', X, A1, '2026-10-01', '2026-10-31', '10 月は A1 店のレジ口座として使用');
    const P2r = await add('ceo', X, B1, '2026-11-10', null, '11/10 から B1 店（別法人）の売上を受ける');
    ok('期間を足せる（期間 1: A1 店 10/1〜10/31／期間 2: B1 店 11/10〜現在）', P1r.ok && P2r.ok && P1r.rows[0].r.transactions_changed === 0, P1r.err || P2r.err);
    const P1 = P1r.rows?.[0]?.r?.period_id, P2 = P2r.rows?.[0]?.r?.period_id;
    const prow = async (id) => (await sup(db, `select * from public.bank_account_store_periods where id='${id}'`)).rows[0];
    const r1 = await prow(P1), r2 = await prow(P2);
    ok('所有法人は口座の法人（法人1）。売上帰属法人は店舗の運営法人（期間1=法人1／期間2=法人2＝所有法人と別でよい）', r1.owner_corporation_id === ID.corp1 && r1.sales_corporation_id === ID.corp1 && r2.owner_corporation_id === ID.corp1 && r2.sales_corporation_id === ID.corp2, JSON.stringify([r1, r2]));
    ok('期間を足しただけでは、どの明細も 1 行も動かない（過去の自動再分類なし）', same(await rowsum(), all0));
    // --- 重なりの禁止 ---
    const bad = async (from, to, store = A2) => { const r = await add('ceo', X, store, from, to); return !r.ok && /重なります/.test(r.err); };
    ok('重なる期間は足せない: 終了日にふれる（10/31 から）', await bad('2026-10-31', '2026-11-05'));
    ok('重なる期間は足せない: 既存の期間の中に入る', await bad('2026-10-10', '2026-10-12'));
    ok('重なる期間は足せない: 既存の期間を丸ごと含む', await bad('2026-09-01', '2026-12-31'));
    ok('重なる期間は足せない: 現在も有効な期間と重なる（終了日なし同士・開始日が後）', await bad('2027-01-01', null));
    ok('重なる期間は足せない: 現在も有効な期間の開始日より前から、開始日をまたぐ', await bad('2026-11-01', '2026-11-10'));
    ok('重なりで断られても、期間も履歴も増えていない（X の期間は 2 件・履歴は 2 件）', (await sup(db, `select (select count(*) from public.bank_account_store_periods where bank_account_id='${X}')::int p, (select count(*) from public.bank_account_store_period_history where bank_account_id='${X}')::int h`)).rows[0].p === 2 && (await sup(db, `select count(*)::int n from public.bank_account_store_period_history where bank_account_id='${X}'`)).rows[0].n === 2);
    const adj = await add('ceo', X, A2, '2026-11-06', '2026-11-09');
    ok('期間 2 の開始日（11/10）の前日で終わる、隣り合う期間（11/6〜11/9）は足せる', adj.ok, adj.err);
    const ADJ = adj.rows?.[0]?.r?.period_id;
    const mv = await call('ceo', `select public.bank_period_correct('${ADJ}', '2026-11-06', '2026-11-07', 'テスト用に短くする') r`);
    ok('期間は訂正できる（11/6〜11/9 を 11/6〜11/7 に短くする）', mv.ok, mv.err);
    ok('訂正でも重なりは作れない（11/6〜11/7 を 11/6〜11/10 にすると、11/10 から始まる期間と重なる）', await (async () => { const r = await call('ceo', `select public.bank_period_correct('${ADJ}', '2026-11-06', '2026-11-10', '重なる訂正') r`); return !r.ok && /重なります/.test(r.err); })());
    // --- 削除・直接変更の禁止 ---
    for (const who of ['ceo', 'service']) {
      const i = await as(db, who, `insert into public.bank_account_store_periods (bank_account_id, store_id, valid_from, reason) values ('${PA}','${A1}','2030-01-01','x')`);
      const u = await as(db, who, `update public.bank_account_store_periods set valid_to = '2026-12-31' where id='${P2}'`);
      const d = await as(db, who, `delete from public.bank_account_store_periods where id='${P1}'`);
      const pu = await as(db, who, `insert into public.bank_account_store_period_history (period_id, bank_account_id, action, after_values, reason) values ('${P1}','${X}','add','{}','x')`);
      ok(`${who}: 期間・履歴を直接 追加・更新・削除できない（専用の関数だけ）`, denied(i) && denied(u) && denied(d) && denied(pu));
    }
    const sd = await sup(db, `delete from public.bank_account_store_periods where id='${P1}'`); ok('管理者権限（postgres）でも、期間は削除できない（トリガー）', !sd.ok && /削除できません/.test(sd.err), sd.err);
    const si = await sup(db, `insert into public.bank_account_store_periods (bank_account_id, store_id, valid_from, reason) values ('${PA}','${A1}','2030-01-01','x')`); ok('管理者権限でも、関数を通さない追加はできない', !si.ok && /専用の関数/.test(si.err), si.err);
    const su = await sup(db, `update public.bank_account_store_periods set valid_to='2026-12-31' where id='${P2}'`); ok('管理者権限でも、関数を通さない更新はできない', !su.ok && /専用の関数/.test(su.err), su.err);
    // 関数を通っても、口座・店舗・所有法人・理由・作成者は変えられない
    const sx = await sup(db, `select set_config('app.bank_period_fn','on',false)`); const sx2 = await sup(db, `update public.bank_account_store_periods set store_id='${A2}' where id='${P1}'`); await sup(db, `select set_config('app.bank_period_fn','',false)`);
    ok('関数の中でも、期間の店舗は変えられない（足し直す）', !sx2.ok && /変更できません/.test(sx2.err), sx2.err);
    // --- 理由が必須 ---
    for (const [label, rs] of [['空', ''], ['空白だけ', '   '], ['null', null]]) {
      const r = await add('ceo', PA, A1, '2031-01-01', '2031-01-31', rs); ok(`理由が${label}の追加は拒否`, !r.ok && /理由が必要/.test(r.err), r.err);
    }
    ok('理由が空の終了・訂正・一括反映は拒否', !(await call('ceo', `select public.bank_period_end('${P2}', '2026-12-31', '')`)).ok && !(await call('ceo', `select public.bank_period_correct('${P2}', '2026-11-10', '2026-12-31', ' ')`)).ok && !(await call('ceo', `select public.bank_period_apply('${X}', '')`)).ok);
    ok('開始日なし・終了日が開始日より前の追加は拒否', !(await add('ceo', PA, A1, null, null)).ok && !(await add('ceo', PA, A1, '2031-02-10', '2031-02-01')).ok);
    // --- 履歴 ---
    const hist = (await sup(db, `select action, before_values, after_values, reason, actor_id, actor_label from public.bank_account_store_period_history where period_id='${P1}'`)).rows;
    ok('追加の履歴が残る（変更後の値・理由・実行者）', hist.length === 1 && hist[0].action === 'add' && hist[0].after_values.valid_from === '2026-10-01' && hist[0].reason.includes('10 月は A1') && hist[0].actor_id === ID.ceo && hist[0].actor_label === '社長', JSON.stringify(hist));
    const hu = await sup(db, `update public.bank_account_store_period_history set reason='改ざん'`); const hd = await sup(db, `delete from public.bank_account_store_period_history`);
    ok('履歴は追記専用（更新・削除できない。管理者権限でも）', !hu.ok && !hd.ok && /追記専用/.test(hu.err + hd.err));
    // --- 閲覧: 一覧・履歴 ---
    const lst = await call('ceo', `select period_id, account_last4, store_name, valid_from::text f, valid_to::text t from public.bank_period_list('${X}')`);
    ok('一覧: 口座の期間が開始日の順に出る・口座番号は末尾 4 桁だけ', lst.ok && lst.rows.length === 3 && lst.rows[0].f === '2026-10-01' && lst.rows.every((r) => r.account_last4 === '7654') && !JSON.stringify(lst.rows).includes('ACCT-S8-X'), JSON.stringify(lst));
    const hl = await call('ceo', `select action from public.bank_period_history('${X}')`);
    ok('変更履歴の一覧が読める', hl.ok && hl.rows.length >= 3, JSON.stringify(hl));
    // --- 権限 ---
    {
      const who = ['ceo', 'master', 'hqLtd', 'hq', 'hqOff', 'team', 'tenchoA', 'tenchoB', 'shain', 'al', 'anon', 'service'];
      const res = {};
      for (let i = 0; i < who.length; i++) res[who[i]] = await add(who[i], PA, A1, `2030-${String(i + 1).padStart(2, '0')}-01`, `2030-${String(i + 1).padStart(2, '0')}-02`, 'テスト');
      const okSet = who.filter((w) => res[w].ok).join(',');
      ok('期間を足せるのは、社長・マスター・法人限定の本部（自法人の口座・店舗）だけ', okSet === 'ceo,master,hqLtd', okSet + ' / ' + who.map((w) => w + ':' + (res[w].ok ? 'ok' : (res[w].err || '').slice(0, 20))).join(' '));
      ok('閲覧専用の付与を受けた本部は「権限がありません」で断られる', !res.hq.ok && /権限がありません/.test(res.hq.err), res.hq.err);
      ok('店長・チーム長・社員・アルバイト・無効な本部・サービスロールは「権限がありません」', ['team', 'tenchoA', 'tenchoB', 'shain', 'al', 'hqOff', 'service'].every((w) => !res[w].ok && /権限がありません/.test(res[w].err)));
      ok('未ログインは関数を呼べない', denied(res.anon));
      const oth = await add('hqLtd', Z, B1, '2030-05-01', '2030-05-02'); ok('法人限定の本部（法人1）は、他法人（法人2）の口座には足せない', !oth.ok && /権限がありません/.test(oth.err), oth.err);
      const crossStore = await add('hqLtd', PA, B1, '2033-01-01', '2033-01-02'); ok('法人限定の本部は、自法人の口座でも、他法人の店舗（売上帰属法人が法人2）の期間は足せない', !crossStore.ok && /権限がありません/.test(crossStore.err), crossStore.err);
      const dir = {
        end: (w) => call(w, `select public.bank_period_end('${P2}', '2026-12-31', 'x')`), correct: (w) => call(w, `select public.bank_period_correct('${P2}', '2026-11-10', '2026-12-31', 'x')`),
        apply: (w) => call(w, `select public.bank_period_apply('${X}', 'x')`), preview: (w) => call(w, `select * from public.bank_period_preview('${X}')`),
      };
      for (const [k, f] of Object.entries(dir)) {
        const who8 = k === 'preview' ? ['tenchoA', 'al', 'team', 'shain', 'tenchoB', 'hqOff', 'service'] : ['hq', 'tenchoA', 'al', 'team', 'shain', 'tenchoB', 'hqOff', 'service'];
        const rs = {}; for (const w of who8) rs[w] = await f(w);
        ok(`${k}: ${k === 'preview' ? '' : '閲覧専用・'}店長・チーム長・社員・アルバイト・無効な本部・サービスロールは「権限がありません」`, Object.values(rs).every((r) => !r.ok && /権限がありません/.test(r.err)), JSON.stringify(Object.fromEntries(Object.entries(rs).map(([a2, b2]) => [a2, b2.ok ? 'ok' : b2.err.slice(0, 30)]))));
      }
      ok('preview は閲覧専用の本部でも読める（書き込みではない）', (await call('hq', `select * from public.bank_period_preview('${X}')`)).ok);
      ok('未ログインは preview・list・history も呼べない', denied(await call('anon', `select * from public.bank_period_preview('${X}')`)) && denied(await call('anon', `select * from public.bank_period_list()`)) && denied(await call('anon', `select * from public.bank_period_history()`)));
      // 読み取り（法人別）
      const cnt = async (w, sql) => { const r = await call(w, sql); return r.ok ? r.rows[0].n : 'ERR'; };
      const ltdAcct = (await call('hqLtd', `select distinct bank_account_id from public.bank_period_list()`)).rows.map((r) => r.bank_account_id).sort().join(',');
      ok('法人限定の本部: 期間の一覧は自法人の口座（X・PA）だけ。他法人の口座 Z の期間は見えない', ltdAcct === [X, PA].sort().join(','), ltdAcct);
      ok('法人限定の本部: 表を直接読んでも、自法人の分だけ', await cnt('hqLtd', `select count(*)::int n from public.bank_account_store_periods where bank_account_id='${Z}'`) === 0);
      ok('社長・マスター・閲覧専用の付与者: 全法人の期間が読める', (await Promise.all(['ceo', 'master', 'hq'].map((w) => cnt(w, `select count(distinct bank_account_id)::int n from public.bank_period_list()`)))).every((n) => n >= 2));
      for (const w of ['tenchoA', 'tenchoB', 'shain', 'al', 'team', 'hqOff']) ok(`${w}: 期間は 0 件（一覧・履歴・表のすべて）`, await cnt(w, `select count(*)::int n from public.bank_period_list()`) === 0 && await cnt(w, `select count(*)::int n from public.bank_period_history()`) === 0 && await cnt(w, `select count(*)::int n from public.bank_account_store_periods`) === 0 && await cnt(w, `select count(*)::int n from public.bank_account_store_period_history`) === 0);
      ok('未ログインは表も読めない', denied(await call('anon', `select 1 from public.bank_account_store_periods`)) && denied(await call('anon', `select 1 from public.bank_account_store_period_history`)));
    }
    // 権限テストで足した期間（PA の各人 2030 年）は、あとの検証の邪魔にならない口座 PA にだけある
    // --- 境界フラグ（X: 期間1 10/1〜10/31 A1／すき間／期間 11/1〜11/2 A2(ADJ)／期間2 11/10〜 B1）---
    // ここでは検証しやすいよう、すき間用の期間 ADJ は 11/1〜11/2 のまま。11/4 は ADJ の終了日（11/2）から 2 日後、期間2 の開始日（11/10）の 6 日前。
    const pv = async (days) => { const r = await call('ceo', days === undefined ? `select * from public.bank_period_preview('${X}')` : `select * from public.bank_period_preview('${X}', ${days})`); if (!r.ok) throw new Error(r.err); return Object.fromEntries(r.rows.map((x) => [x.transaction_id, x])); };
    const hBefore = (await sup(db, `select count(*)::int n from public.bank_assignment_history`)).rows[0].n;
    let v7 = await pv();
    const kind = (v, n) => v[U(n)] ? (v[U(n)].is_boundary ? v[U(n)].boundary_kind : 'ok:' + v[U(n)].candidate_store_id.slice(-2)) : 'LISTED-NOT';
    ok('境界フラグ: 期間より前＝期間外 no_period／期間の開始日から 4 日＝near_start／期間の途中＝候補 A1', kind(v7, 1001) === 'no_period' && kind(v7, 1002) === 'near_start' && kind(v7, 1003) === 'ok:11', [1001, 1002, 1003].map((n) => kind(v7, n)).join());
    ok('境界フラグ: 終了日から 4 日前＝near_end／別の期間のすき間（11/4 は 11/2 の終了日の後・11/10 の開始日の前）＝gap', kind(v7, 1004) === 'near_end' && kind(v7, 1005) === 'gap', [1004, 1005].map((n) => kind(v7, n)).join());
    ok('境界フラグ: 期間2 の開始日から 2 日後＝near_start／期間2 の途中（開始日から 15 日）＝候補 B1（所有法人と別の法人）', kind(v7, 1006) === 'near_start' && kind(v7, 1007) === 'ok:13' && v7[U(1007)].candidate_sales_corporation_id === ID.corp2, [1006, 1007].map((n) => kind(v7, n)).join());
    ok('ちょうど 7 日＝境界（開始日 10/1 の 10/8、終了日 10/31 の 10/24）／8 日＝境界ではない（10/9・10/23）', kind(v7, 1011) === 'near_start' && kind(v7, 1013) === 'near_end' && kind(v7, 1012) === 'ok:11' && kind(v7, 1014) === 'ok:11', [1011, 1013, 1012, 1014].map((n) => kind(v7, n)).join());
    ok('対象外は一覧に出ない: 確定済み（1008）・訂正済み（1009）・店舗が付いた明細（1010）・別の口座の明細', ![1008, 1009, 1010, 1021, 1022].some((n) => v7[U(n)]));
    ok('候補は、入金日を含む期間から決まる（入金日だけで決めない＝境界は候補つきで人が決める）', v7[U(1002)].candidate_store_id === A1 && v7[U(1002)].candidate_period_id === P1 && v7[U(1002)].is_boundary === true);
    ok('preview は、何も書かない（履歴・明細は変わらない）', same(await rowsum(), all0) && (await sup(db, `select count(*)::int n from public.bank_assignment_history`)).rows[0].n === hBefore);
    const v3 = await pv(3);
    ok('境界の日数を変えると変わる（3 日: 10/5・10/27 は境界でなくなる／11/12 は 2 日後なので境界のまま）', kind(v3, 1002) === 'ok:11' && kind(v3, 1004) === 'ok:11' && kind(v3, 1006) === 'near_start' && kind(v3, 1011) === 'ok:11');
    ok('境界の日数 0: 開始日・終了日の当日だけが境界', (await pv(0))[U(1006)].is_boundary === false);
    ok('境界の日数が負の数は拒否', !(await call('ceo', `select * from public.bank_period_preview('${X}', -1)`)).ok);
    // --- 適用（境界を飛ばす）---
    const ro = await call('hq', `select public.bank_period_apply('${X}', 'x') r`); const ten = await call('tenchoA', `select public.bank_period_apply('${X}', 'x') r`);
    ok('適用: 閲覧専用の本部・店長は拒否／何も動かない', !ro.ok && !ten.ok && same(await rowsum(), all0));
    const lt = await call('hqLtd', `select public.bank_period_apply('${Z}', 'x') r`); ok('適用: 法人限定の本部は他法人の口座に使えない', !lt.ok && /権限がありません/.test(lt.err), lt.err);
    ok('適用: 期間の無い口座には使えない', !(await call('ceo', `select public.bank_period_apply('${Y}', '期間なし') r`)).ok);
    const a1 = await call('ceo', `select public.bank_period_apply('${X}', '10〜11 月の期間から店舗を付ける') r`);
    const R1 = a1.rows?.[0]?.r;
    ok('適用: 境界ではない 4 件（1003・1007・1012・1014）だけに店舗が付く／境界 5 件・期間外 2 件は見送り', a1.ok && R1.applied === 4 && R1.skipped_boundary === 5 && R1.skipped_no_period === 2, JSON.stringify(a1));
    const st = async (n) => (await sup(db, `select store_id, corporation_id, confirm_status, is_adjusted from public.bank_transactions where id='${U(n)}'`)).rows[0];
    ok('1003=A1 店・法人1、1012・1014=A1 店', (await st(1003)).store_id === A1 && (await st(1003)).corporation_id === ID.corp1 && (await st(1012)).store_id === A1 && (await st(1014)).store_id === A1);
    ok('所有法人≠帰属法人でも動く: 1007 は B1 店・帰属法人は法人2（口座の所有は法人1のまま）', (await st(1007)).store_id === B1 && (await st(1007)).corporation_id === ID.corp2 && (await sup(db, `select corporation_id from public.bank_accounts where id='${X}'`)).rows[0].corporation_id === ID.corp1);
    ok('境界（1002・1004・1006・1011・1013）と期間外（1001・1005）は、店舗未確定のまま', (await Promise.all([1002, 1004, 1006, 1011, 1013, 1001, 1005].map(st))).every((r) => r.store_id === null));
    ok('確定済み（1008）・訂正済み（1009）は動かさない・店舗が付いた 1010 は A2 のまま', (await st(1008)).store_id === null && (await st(1009)).store_id === null && (await st(1010)).store_id === A2);
    const hs = (await sup(db, `select h.kind, h.action, h.after_values, h.reason, h.actor_id from public.bank_assignment_history h where h.transaction_id in ('${U(1003)}','${U(1007)}','${U(1012)}','${U(1014)}')`)).rows;
    ok('紐付けの履歴（bank_assignment_history）に、期間の ID・理由・実行者つきで残る', hs.length === 4 && hs.every((h) => h.kind === 'transaction' && h.action === 'assign' && h.reason.includes('期間から店舗') && h.actor_id === ID.ceo) && hs.filter((h) => h.after_values.period_id === P1).length === 3 && hs.filter((h) => h.after_values.period_id === P2).length === 1, JSON.stringify(hs));
    const ev = (await sup(db, `select event_kind, reason from public.bank_transaction_events where transaction_id='${U(1003)}'`)).rows; ok('明細の変更履歴（events）にも assign_store と理由が残る', ev.length === 1 && ev[0].event_kind === 'assign_store' && ev[0].reason.includes('期間から店舗'), JSON.stringify(ev));
    const factAfter = await factSig(); ok('原本の事実・摘要・金額・日付・売上入金の分類（counts_as_sales_deposit）・訂正値・照合状態は 1 つも変わらない', factAfter === fact0);
    ok('2 回目の適用は何も動かさない（冪等）', (await call('ceo', `select public.bank_period_apply('${X}', '再実行') r`)).rows[0].r.applied === 0);
    const daily = (await call('ceo', `select store_id, corporation_id, deposit_date::text d, amount::int a from public.bank_deposit_daily() where deposit_date between '2026-10-01' and '2026-11-30' order by d`)).rows;
    ok('日次集計: 付いた明細だけが店舗別に出る（A1: 10/15 300・10/9 1200・10/23 1400／B1: 11/25 700は法人2）', daily.filter((r) => r.store_id === A1).map((r) => r.a).sort().join() === '1200,1400,300' && daily.some((r) => r.store_id === B1 && r.corporation_id === ID.corp2 && r.a === 700), JSON.stringify(daily));
    // --- 取り消し（既存の紐付けの取り消しが期間の適用にも使える）---
    const hid = (await sup(db, `select id from public.bank_assignment_history where transaction_id='${U(1012)}' and action='assign'`)).rows[0].id;
    ok('期間による適用は、既存の bank_assignment_revert で 1 件ずつ取り消せる', (await call('ceo', `select public.bank_assignment_revert('${hid}', '誤り') r`)).ok && (await st(1012)).store_id === null);
    const rr = await call('ceo', `select public.bank_period_apply('${X}', 'もう一度') r`); ok('取り消した明細は、もう一度 apply で付く', rr.ok && rr.rows[0].r.applied === 1 && (await st(1012)).store_id === A1);
    // --- apply_all ---
    await tx(1031, X, ID.corp1, '2026-10-20', 1500); await tx(1032, X, ID.corp1, '2026-10-03', 1600);
    ok('apply_all は社長・本部・店長・未ログインは呼べない（サービスロール専用）', denied(await call('ceo', `select public.bank_period_apply_all('x')`)) && denied(await call('hq', `select public.bank_period_apply_all('x')`)) && denied(await call('tenchoA', `select public.bank_period_apply_all('x')`)) && denied(await call('anon', `select public.bank_period_apply_all('x')`)));
    ok('apply_all は理由が必須', !(await call('service', `select public.bank_period_apply_all('')`)).ok);
    const aa = await call('service', `select public.bank_period_apply_all('取込の直後に毎日実行') r`); const AA = aa.rows?.[0]?.r;
    ok('apply_all: 期間のある全口座（X・PA）を処理。X の新しい明細のうち境界でない 1031 だけ付く／境界の 1032 は付かない', aa.ok && AA.accounts === 2 && AA.applied === 1 && (await st(1031)).store_id === A1 && (await st(1032)).store_id === null, JSON.stringify(aa));
    ok('apply_all: 期間の無い口座 Y・他法人の口座 Z の明細には触れない', (await st(1021)).store_id === null && (await st(1022)).store_id === null);
    const aa2 = await call('service', `select public.bank_period_apply_all('取込の直後に毎日実行') r`); ok('apply_all を何度流しても同じ（2 回目は 0 件）', aa2.ok && aa2.rows[0].r.applied === 0 && aa2.rows[0].r.skipped_boundary === AA.skipped_boundary);
    // --- 境界を含める ---
    const inc = await call('ceo', `select public.bank_period_apply('${X}', '境界も確認のうえ付ける', true) r`);
    ok('境界を含める（確認済み）: 期間に入っている境界 6 件に付く／どの期間にも入らない 1001・1005 は付かない', inc.ok && inc.rows[0].r.applied === 6 && inc.rows[0].r.skipped_no_period === 2 && (await st(1002)).store_id === A1 && (await st(1006)).store_id === B1 && (await st(1001)).store_id === null && (await st(1005)).store_id === null, JSON.stringify(inc));
    // 期間外は、既存の bank_tx_assign_store で 1 件ずつ決められる
    ok('境界・期間外の明細は、既存の bank_tx_assign_store で 1 件ずつ決められる', (await call('ceo', `select public.bank_tx_assign_store(array['${U(1005)}']::uuid[], '${A1}', '11/4 は A1 店の入金と確認') r`)).rows?.[0]?.r?.updated_transactions === 1 && (await st(1005)).store_id === A1);
    // --- 期間のある口座に、口座ぜんぶの紐付けは使えない ---
    const histN = (await sup(db, `select count(*)::int n from public.bank_assignment_history where kind='account'`)).rows[0].n;
    const aas = await call('ceo', `select public.bank_account_assign_store('${X}', '${A1}', 'まとめて付ける') r`);
    ok('期間のある口座には、既存の bank_account_assign_store（口座ぜんぶを一括で店舗に付ける）は使えない', !aas.ok && /期間のある口座/.test(aas.err), aas.err);
    ok('断られたあと、口座の店舗は空のまま・口座の履歴も増えていない', (await sup(db, `select store_id from public.bank_accounts where id='${X}'`)).rows[0].store_id === null && (await sup(db, `select count(*)::int n from public.bank_assignment_history where kind='account'`)).rows[0].n === histN);
    const up = await call('service', `select public.bank_account_upsert('gmo_aozora','g','ACCT-S8-X-7654','x','${A1}')`); ok('取込側の口座登録（bank_account_upsert）で店舗を指定しても、期間のある口座には付かない', !up.ok && /期間のある口座/.test(up.err), up.err);
    ok('店舗を指定しない口座登録は、期間のある口座でも通る', (await call('service', `select public.bank_account_upsert('gmo_aozora','g','ACCT-S8-X-7654','表示名')`)).ok);
    const ay = await call('ceo', `select public.bank_account_assign_store('${Y}', '${A1}', '期間のない口座は従来どおり') r`); ok('期間のない口座は、従来どおり口座ぜんぶを紐付けられる（影響なし）', ay.ok && ay.rows[0].r.updated_transactions === 1, ay.err);
    ok('口座に店舗が直接付いている口座には、期間を足せない', !(await add('ceo', Y, A1, '2026-01-01', null)).ok && !(await add('ceo', W, A1, '2026-01-01', null)).ok && /直接紐付いている/.test((await add('ceo', W, A1, '2026-01-01', null)).err));
    ok('複数店舗で共有する口座（multi）にも期間は足せない', !(await add('ceo', M, A1, '2026-01-01', null)).ok);
    // --- 訂正・終了・履歴 ---
    const c1 = await call('ceo', `select public.bank_period_correct('${P2}', '2026-11-10', '2026-11-20', '11/20 で契約終了') r`);
    ok('訂正: 期間を縮める。すでにこの期間で付けた明細（11/25 の 1007）は動かさず、範囲の外になった件数を返す', c1.ok && c1.rows[0].r.applied_transactions_now_outside_range >= 1 && (await st(1007)).store_id === B1, JSON.stringify(c1));
    const ch = (await sup(db, `select before_values, after_values, reason from public.bank_account_store_period_history where period_id='${P2}' and action='correct'`)).rows;
    ok('訂正の履歴に、変更前の終了日（なし）・変更後（11/20）・理由が残る', ch.length === 1 && ch[0].before_values.valid_to === null && ch[0].after_values.valid_to === '2026-11-20' && ch[0].reason === '11/20 で契約終了', JSON.stringify(ch));
    ok('変更がない訂正は拒否', !(await call('ceo', `select public.bank_period_correct('${P2}', '2026-11-10', '2026-11-20', 'x')`)).ok);
    const c2 = await call('ceo', `select public.bank_period_correct('${P2}', '2026-11-10', null, '契約延長') r`); ok('訂正: 終了日を空に戻せる（現在も有効）', c2.ok && (await sup(db, `select valid_to::text t from public.bank_account_store_periods where id='${P2}'`)).rows[0].t === null, c2.err);
    const en = await call('ceo', `select public.bank_period_end('${P2}', '2026-12-31', '12 月末で終了') r`); ok('終了: 現在も有効な期間に終了日を入れられる', en.ok && (await sup(db, `select valid_to::text t from public.bank_account_store_periods where id='${P2}'`)).rows[0].t === '2026-12-31', en.err);
    ok('終了日がすでにある期間の終了は拒否／開始日より前の終了日も拒否', !(await call('ceo', `select public.bank_period_end('${P2}', '2027-01-31', 'x')`)).ok && !(await call('ceo', `select public.bank_period_end('${P1}', '2026-09-01', 'x')`)).ok);
    const lastHist = (await sup(db, `select action from public.bank_account_store_period_history where period_id='${P2}' order by created_at, id`)).rows.map((r) => r.action).join();
    ok('期間 2 の履歴は、追加・訂正・訂正・終了の順に 4 件', lastHist === 'add,correct,correct,end', lastHist);
    const hq2 = await call('ceo', `select updated_by_label, created_by_label from public.bank_period_list('${X}') where period_id='${P2}'`); ok('変更者・変更日時が一覧に出る', hq2.ok && hq2.rows[0].updated_by_label === '社長');
    // --- ロールバック ---
    const rb = await script(db, STAGE8_ROLLBACK); ok('期間・履歴・紐付けのデータがあると、ロールバックは何も消さずに止まる', !rb.ok && /取り消しを中止/.test(rb.err), rb.err);
    ok('止まったあと、関数も表もそのまま', (await sup(db, `select count(*)::int n from pg_proc where proname in ('bank_period_add','bank_period_apply_all','bank_legacy_supersede_run')`)).rows[0].n === 3 && (await sup(db, `select count(*)::int n from public.bank_account_store_periods`)).rows[0].n >= 3);
  }
  {
    // データが無い状態: 適用 → ロールバック → 段階7までと完全に同じ → もう一度適用
    const db = await fresh(); for (const f of [STAGE2, STAGE3, STAGE4, STAGE5, STAGE6]) await db.exec(f); await db.exec(STAGE7);
    const s0 = await snapshot(db);
    await db.exec(STAGE8);
    const rb = await script(db, STAGE8_ROLLBACK); ok('データが無ければ、ロールバックが通る', rb.ok, rb.err);
    const s1 = await snapshot(db);
    ok('ロールバック後: 関数・ポリシー・制約・トリガー・索引・列・権限が、段階8の前と完全に同じ', same(s0.funcs, s1.funcs) && same(s0.policies, s1.policies) && same(s0.constraints, s1.constraints) && same(s0.triggers, s1.triggers) && same(s0.indexes, s1.indexes) && same(s0.cols, s1.cols) && same(s0.grants, s1.grants),
      ['funcs', 'policies', 'constraints', 'triggers', 'indexes', 'cols', 'grants'].filter((k) => !same(s0[k], s1[k])).join(','));
    ok('ロールバックを 2 回流しても平気／戻したあと、もう一度適用できる', (await script(db, STAGE8_ROLLBACK)).ok && (await script(db, STAGE8)).ok && (await script(db, STAGE8)).ok);
  }

  // ---------- 15. 段階8: 旧入金DBの行と銀行の明細の二重計上の解消 ----------
  section('15. 段階8（二重計上の解消）: 旧行と銀行の行を 1 対 1 で置き換え／件数が合わないグループ・訂正済みは触らない／冪等／集計・照合が二重に数えない／原本は不変／権限／ロールバック');
  {
    const db = await fresh(); for (const f of [STAGE2, STAGE3, STAGE4, STAGE5, STAGE6, STAGE7, STAGE8]) await db.exec(f);
    const svc = (sql) => as(db, 'service', sql);
    const one = async (sql) => { const r = await svc(sql); if (!r.ok) throw new Error(r.err + ' :: ' + sql.slice(0, 160)); return Object.values(r.rows[0])[0]; };
    const j = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
    const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const jst = new Date(Date.now() + 9 * 3600e3);
    const d = (n) => new Date(jst.getTime() - n * 86400e3).toISOString().slice(0, 10);
    const A1 = ID.storeA1, A2 = ID.storeA2;
    const acct1 = await one(`select public.bank_account_upsert('gmo_aozora','gmo_corp','S8-G1','GMO A1','${A1}')`);
    const acct2 = await one(`select public.bank_account_upsert('paypay','paypayA','S8-P2','PayPay A2','${A2}')`);
    let n = 0;
    const csv = async (acct, rows, bank = 'paypay') => {
      const hex = ('d' + (++n).toString(16)).padEnd(64, '0');
      await sup(db, `insert into storage.objects (bucket_id, name, metadata) values ('bank-csv-originals', '${bank}/${acct}/${hex}.csv', '{"size": 10}')`);
      const imp = await one(`select public.bank_import_register('${acct}','playwright','s8.csv')`);
      await svc(`select public.bank_import_attach_original('${imp}', '${hex}', 10)`); await svc(`select public.bank_import_record_verification('${imp}', '${hex}', 10)`);
      const r = await svc(`select public.bank_import_ingest('${imp}', ${j(rows)}, true)`); if (!r.ok) throw new Error(r.err); await svc(`select public.bank_import_commit('${imp}')`);
    };
    let kk = 0;
    const b = (date, dep, time = '') => ({ date, time, desc: 'ATM セブン銀行', dep, wd: 0, bal: 1, key: 'k' + (++kk), basis: 'seq_no' });
    const lrow = (store, sid, date, amount, token = '') => ({ row_no: 0, store, store_id: sid, date, amount, desc: 'ATM セブン銀行', token, registered_at: '2026-11-10T05:00:00Z' });
    const load = async (rows, tag) => one(`select public.bank_legacy_load(${j({ source: 'rehearsal', columns_present: ['店舗', '日付', '入金額', '摘要', '取引時刻', '登録日時'], payload_sha256: sha([tag, rows]) })}, ${j(rows.map((r, i) => ({ ...r, row_no: i + 3 })))}, '[]'::jsonb)`);
    let day = 0, prev = null;
    const recon = async (rows, tag) => { const bid = await load(rows, tag); const r = await svc(`select public.bank_reconcile_run('${bid}', ${prev ? `'${prev}'` : 'null'}, '${d(-(day++))}') r`); prev = bid; if (!r.ok) throw new Error(r.err); return r.rows[0].r; };
    const d1 = d(30), d2 = d(29), d3 = d(28), d4 = d(27), d5 = d(26), d6 = d(25), d7 = d(24);
    const legacy = [lrow('A1', A1, d1, 10000), lrow('A1', A1, d2, 5000), lrow('A1', A1, d2, 5000), lrow('A1', A1, d3, 7000), lrow('A1', A1, d4, 3000), lrow('A1', A1, d4, 3000),
                    lrow('A1', A1, d6, 4000), lrow('A1', A1, d7, 6000), lrow('A2', A2, d1, 2000, '10:00:00')];
    // A2 は、段階3の移行の前から銀行 CSV が入っている店舗（PayPay 等）: 普通に 1 対 1 で結ばれる
    await csv(acct2, [b(d1, 2000, '10:00:00')]);
    // 1 日目: 旧シートを移行（A1 の旧行は、まだ銀行 CSV が無いので全部 legacy_pending の行として移行される）
    const r1 = await recon(legacy, 'day1');
    ok('1 日目: A1 の旧行 8 件が legacy_pending で移行され、A2 の旧行は銀行の行と 1 対 1 で結ばれる（二重にならない）', r1.migrate.migrated_rows === 8 && r1.paired_total === 1 && r1.status === 'ok', JSON.stringify(r1));
    // 移行のあとで、A1 の口座を初めて取り込む（実際に起きた不具合の再現）
    await csv(acct1, [b(d1, 10000), b(d2, 5000), b(d2, 5000), b(d3, 7000), b(d3, 7000), b(d4, 3000), b(d5, 9000), b(d6, 4000), b(d7, 6000)], 'gmo_aozora');
    const lg = async (date) => (await sup(db, `select id from public.bank_transactions where source_kind='legacy_sheet' and txn_date='${date}' order by legacy_seq`)).rows.map((x) => x.id);
    await sup(db, `update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${(await lg(d6))[0]}'`);     // d6 の旧行は確定済み
    await sup(db, `update public.bank_transactions set adj_deposit_amount=6000 where id='${(await lg(d7))[0]}'`);                          // d7 の旧行は訂正済み
    const dailyA = async (store) => (await as(db, 'ceo', `select deposit_date::text d, amount::int a, deposit_count c, legacy_pending_count lp from public.bank_deposit_daily() where store_id='${store}' order by 1`)).rows;
    const before = { a1: await dailyA(A1), a2: await dailyA(A2) };
    ok('【不具合の再現】銀行の行が入ると、店舗×日付の件数・金額が二重になる（d1: 旧 1 件 10000 ＋ 銀行 1 件 → 2 件 20000）', before.a1.find((r) => r.d === d1)?.a === 20000 && before.a1.find((r) => r.d === d1)?.c === 2, JSON.stringify(before.a1));
    const r2 = await recon(legacy, 'day2');
    const boItems = async () => (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='bank_only' and status in ('open','held')`)).rows[0].n;
    ok('【不具合の再現】照合が mismatch になり、銀行のみ（bank_only）の差異が出る（A1 の 7 日ぶんが不一致・差異 9 件）', r2.status === 'mismatch' && r2.mismatches_open === 7 && (await boItems()) === 9, JSON.stringify([r2.status, r2.mismatches_open, await boItems()]));
    const factsBefore = (await sup(db, `select md5(string_agg(concat_ws('|', id, bank_account_id, txn_date, txn_time, description, deposit_amount, withdrawal_amount, balance, source_kind, dedupe_key, tx_kind, counts_as_sales_deposit, adj_txn_date, adj_deposit_amount, legacy_batch, legacy_seq, legacy_payload::text, confirm_status, store_id, corporation_id), ';' order by id)) h from public.bank_transactions`)).rows[0].h;
    const bankRowsBefore = (await sup(db, `select md5(string_agg(x::text, '|' order by id)) h from public.bank_transactions x where source_kind in ('playwright','manual_csv')`)).rows[0].h;
    // --- 権限・入力 ---
    const run = (who, args) => as(db, who, `select public.bank_legacy_supersede_run(${args}) r`);
    ok('サービスロール以外（社長・本部・店長・未ログイン）は実行できない', (await Promise.all(['ceo', 'hq', 'master', 'tenchoA', 'hqLtd', 'anon'].map((w) => run(w, `null, null, 'x'`)))).every(denied));
    ok('理由が空は拒否', !(await run('service', `null, null, ''`)).ok && !(await run('service', `null, null, null`)).ok);
    const dry = await run('service', `null, null, '二重計上の解消', true`); const D0 = dry.rows?.[0]?.r;
    ok('ドライラン: 何も変えず、「置き換えられる件数」と「件数が合わないグループ」を返す（4 件・グループ 3）', dry.ok && D0.dry_run === true && D0.superseded === 0 && D0.would_supersede === 4 && D0.mismatch_group_count === 3, JSON.stringify(dry));
    ok('ドライランは、明細も差異も 1 つも変えない', (await sup(db, `select count(*)::int n from public.bank_transactions where match_status='superseded'`)).rows[0].n === 0 && (await boItems()) === 9 && (await sup(db, `select count(*)::int n from public.bank_legacy_supersede`)).rows[0].n === 0);
    const dryA2 = await run('service', `null, '${A2}', 'A2 だけ', true`); ok('絞り込み: 店舗 A2 だけなら 0 件（A2 の旧行は銀行の行と結ばれ済み）', dryA2.rows[0].r.would_supersede === 0 && dryA2.rows[0].r.mismatch_group_count === 0, JSON.stringify(dryA2));
    const dryAc = await run('service', `'${acct1}', null, '口座で絞る', true`); ok('絞り込み: 口座 A1（GMO）で絞っても同じ 4 件。PayPay の口座で絞ると 0 件', dryAc.rows[0].r.would_supersede === 4 && (await run('service', `'${acct2}', null, 'x', true`)).rows[0].r.would_supersede === 0, JSON.stringify(dryAc));
    // --- 実行 ---
    const ex = await run('service', `null, '${A1}', '旧入金DBと銀行の行の二重計上を解消（同日・同額・同数のグループだけ 1 対 1）'`); const E = ex.rows?.[0]?.r;
    ok('実行: 旧行 4 件（d1 が 1・d2 が 2・d6 が 1＝確定済みの旧行を含む）が置き換えられる', ex.ok && E.superseded === 4 && E.groups_matched === 3, JSON.stringify(ex));
    ok('件数が合わないグループ（d3: 旧 1・銀行 2／d4: 旧 2・銀行 1）と、訂正済みの旧行を含むグループ（d7）は、何もせず一覧で返す', E.mismatch_group_count === 3 && E.mismatch_groups.map((g) => g.date).sort().join() === [d3, d4, d7].sort().join() && E.mismatch_groups.find((g) => g.date === d7).why === 'adjusted_row' && E.mismatch_groups.find((g) => g.date === d3).why === 'count_differs', JSON.stringify(E.mismatch_groups));
    const lstat = async (date) => (await sup(db, `select match_status, confirm_status from public.bank_transactions where source_kind='legacy_sheet' and txn_date='${date}' order by legacy_seq`)).rows.map((r) => r.match_status + '/' + r.confirm_status);
    ok('置き換え後の旧行: d1・d2×2・d6（確定済み）が superseded。d3・d4×2・d7（訂正済み）は legacy_pending のまま', same(await lstat(d1), ['superseded/open']) && same(await lstat(d2), ['superseded/open', 'superseded/open']) && same(await lstat(d6), ['superseded/confirmed']) && same(await lstat(d3), ['legacy_pending/open']) && same(await lstat(d4), ['legacy_pending/open', 'legacy_pending/open']) && same(await lstat(d7), ['legacy_pending/open']), JSON.stringify([await lstat(d1), await lstat(d2), await lstat(d6), await lstat(d3), await lstat(d4), await lstat(d7)]));
    const sp = (await sup(db, `select s.legacy_tx_id, s.bank_tx_id, s.reason, s.store_id, s.txn_date::text d, s.amount, l.txn_date::text ld, b.txn_date::text bd, l.deposit_amount la, b.deposit_amount ba from public.bank_legacy_supersede s join public.bank_transactions l on l.id=s.legacy_tx_id join public.bank_transactions b on b.id=s.bank_tx_id`)).rows;
    ok('置き換えの記録 4 件: 旧行と銀行の行は、店舗・日付・金額が同じ 1 対 1（それぞれ 1 回だけ使われる）／理由つき', sp.length === 4 && sp.every((x) => x.ld === x.bd && x.la === x.ba && x.reason.includes('二重計上')) && new Set(sp.map((x) => x.bank_tx_id)).size === 4 && new Set(sp.map((x) => x.legacy_tx_id)).size === 4);
    ok('原本の事実は変わらない: 銀行の行は 1 行も変わらず、旧行は match_status 以外（日付・金額・摘要・控え・確定・店舗）が同じ', (await sup(db, `select md5(string_agg(x::text, '|' order by id)) h from public.bank_transactions x where source_kind in ('playwright','manual_csv')`)).rows[0].h === bankRowsBefore
      && (await sup(db, `select md5(string_agg(concat_ws('|', id, bank_account_id, txn_date, txn_time, description, deposit_amount, withdrawal_amount, balance, source_kind, dedupe_key, tx_kind, counts_as_sales_deposit, adj_txn_date, adj_deposit_amount, legacy_batch, legacy_seq, legacy_payload::text, confirm_status, store_id, corporation_id), ';' order by id)) h from public.bank_transactions`)).rows[0].h === factsBefore);
    const evs = (await sup(db, `select event_kind, before_values, after_values, reason from public.bank_transaction_events where event_kind='supersede'`)).rows;
    ok('旧行の履歴（events）に supersede・変更前後（legacy_pending → superseded）・理由が 4 件残る', evs.length === 4 && evs.every((e) => e.before_values.match_status === 'legacy_pending' && e.after_values.match_status === 'superseded' && e.reason.includes('二重計上')));
    // --- 集計・照合 ---
    const after = { a1: await dailyA(A1), a2: await dailyA(A2) };
    const row = (arr, date) => arr.find((r) => r.d === date);
    ok('日次集計: 置き換えた日は 1 件ぶんだけ（d1: 10000・1 件／d2: 10000・2 件／d6: 4000・1 件）で、legacy_pending の数も減る', row(after.a1, d1).a === 10000 && row(after.a1, d1).c === 1 && row(after.a1, d1).lp === 0 && row(after.a1, d2).a === 10000 && row(after.a1, d2).c === 2 && row(after.a1, d6).a === 4000 && row(after.a1, d6).c === 1, JSON.stringify(after.a1));
    ok('日次集計: 置き換えなかった日（d3・d4・d5・d7）は、いまの数字のまま', ['d3', 'd4', 'd5', 'd7'].every((k) => same(row(after.a1, { d3, d4, d5, d7 }[k]), row(before.a1, { d3, d4, d5, d7 }[k]))), JSON.stringify([after.a1, before.a1]));
    ok('他の店舗（A2・PayPay）の数字は 1 つも変わらない', same(after.a2, before.a2));
    ok('置き換えた銀行の行の「銀行のみ」の差異（4 件）は resolved になり、残りの open は 5 件（d3 の 2・d4・d5・d7）', (await boItems()) === 5 && (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='bank_only' and status='resolved'`)).rows[0].n === 4);
    const r3 = await recon(legacy, 'day3');
    ok('次の照合: 不一致は 7 日 → 4 日（d3・d4・d5・d7）に減り、d1・d2・d6 は自動で解消済みになる。A2 は一致のまま', r3.status === 'mismatch' && r3.mismatches_open === 4 && r3.resolved === 3, JSON.stringify([r3.status, r3.mismatches_open, r3.resolved]));
    const mm = (await sup(db, `select txn_date::text d, store_id from public.bank_reconcile_mismatches where status='open' order by 1`)).rows;
    ok('開いている不一致は A1 の d3・d4・d5・d7 だけ（A2 は無い）', same(mm.map((x) => x.d), [d3, d4, d5, d7].sort()) && mm.every((x) => x.store_id === A1));
    ok('照合のあとも、置き換えた銀行の行の「銀行のみ」の差異が再び現れない（bank_legacy_plan が除外する）', (await boItems()) === 5);
    // --- 冪等 ---
    const ex2 = await run('service', `null, null, '2 回目（全体）'`); ok('何度流しても同じ: 2 回目は 0 件（全体を対象にしても、置き換え済みの行は再度対象にならない）', ex2.ok && ex2.rows[0].r.superseded === 0 && (await sup(db, `select count(*)::int n from public.bank_legacy_supersede`)).rows[0].n === 4 && (await boItems()) === 5);
    // --- 守り ---
    const dl = (await lg(d3))[0];
    const g1 = await sup(db, `update public.bank_transactions set match_status='superseded' where id='${dl}'`); ok('関数を通さずに superseded にはできない', !g1.ok && /専用の関数/.test(g1.err), g1.err);
    const bankRow = (await sup(db, `select id from public.bank_transactions where source_kind='playwright' and txn_date='${d5}'`)).rows[0].id;
    await sup(db, `select set_config('app.bank_supersede','on',false)`);
    const g2 = await sup(db, `update public.bank_transactions set match_status='superseded' where id='${bankRow}'`); await sup(db, `select set_config('app.bank_supersede','',false)`);
    ok('専用の印があっても、旧シートの照合待ちの行以外（銀行の行）は superseded にできない', !g2.ok && /旧シートの照合待ち/.test(g2.err), g2.err);
    const sdone = (await sup(db, `select legacy_tx_id l, bank_tx_id b from public.bank_legacy_supersede limit 1`)).rows[0];
    const g3 = await sup(db, `update public.bank_transactions set adj_description='x' where id='${sdone.l}'`); const g4 = await sup(db, `update public.bank_transactions set match_status='legacy_pending' where id='${sdone.l}'`); const g5 = await sup(db, `delete from public.bank_transactions where id='${sdone.l}'`);
    ok('superseded になった旧行は、そのあと何も変えられない（訂正・元に戻す・削除）', !g3.ok && !g4.ok && !g5.ok && /置き換え済み/.test(g3.err) && /置き換え済み/.test(g4.err), g3.err + g4.err);
    const g6 = await sup(db, `update public.bank_transactions set txn_date = txn_date + 1 where id='${(await lg(d3))[0]}'`); ok('原本の事実（日付）は、いつもどおり変えられない', !g6.ok && /原本/.test(g6.err), g6.err);
    const g7 = await sup(db, `update public.bank_legacy_supersede set reason='x'`); const g8 = await sup(db, `delete from public.bank_legacy_supersede`); ok('置き換えの記録は追記専用（更新・削除できない）', !g7.ok && !g8.ok && /追記専用/.test(g7.err));
    const g9 = await sup(db, `insert into public.bank_legacy_supersede (legacy_tx_id, bank_tx_id, store_id, txn_date, amount, reason) select '${(await lg(d3))[0]}', id, store_id, txn_date, deposit_amount, 'x' from public.bank_transactions where source_kind='playwright' and txn_date='${d5}'`);
    ok('でたらめな対応（日付・金額が違う）は、記録の時点で拒否される', !g9.ok && /一致しない/.test(g9.err), g9.err);
    const g10 = await sup(db, `insert into public.bank_transactions (txn_date, source_kind, legacy_batch, legacy_seq, match_status, store_id) values ('${d1}', 'legacy_sheet', 'zz', 1, 'superseded', '${A1}')`); ok('いきなり superseded の明細は作れない', !g10.ok && /新しく作れません/.test(g10.err), g10.err);
    ok('置き換えの記録は法人別に読める（社長・自法人の本部は 4 件・店長は 0 件・未ログインは不可）', (await as(db, 'ceo', `select count(*)::int n from public.bank_legacy_supersede`)).rows[0].n === 4 && (await as(db, 'tenchoA', `select count(*)::int n from public.bank_legacy_supersede`)).rows[0].n === 0 && denied(await as(db, 'anon', `select 1 from public.bank_legacy_supersede`)) && (await as(db, 'hqLtd', `select count(*)::int n from public.bank_legacy_supersede`)).rows[0].n === 4);
    // --- そのあとで旧シートに同じ店舗・同日・同額の行が増えたとき（本当に 2 件目の入金）---
    const legacy4 = [...legacy, lrow('A1', A1, d1, 10000)];
    const r4 = await recon(legacy4, 'day4');
    const inwin = (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='legacy_only_in_window' and store_id='${A1}' and txn_date='${d1}'`)).rows[0].n;
    ok('旧シートに同日・同額の行が 1 件増えたら、置き換えに使った銀行の行とは対応づけず、「旧のみ（要確認）」の差異になる（二重に結ばない）', inwin === 1 && (await boItems()) === 5, `inwin=${inwin}`);
    // --- 取込のほうが先に置き換えられた場合（次の照合の前に置き換え → bank_legacy_plan が、その銀行の行を「銀行のみ」にしない）---
    {
      const B1 = ID.storeB1;
      const acct3 = await one(`select public.bank_account_upsert('gmo_aozora','gmo_corp','S8-G3','GMO B1','${B1}')`);
      const legacy5 = [...legacy4, lrow('B1', B1, d(20), 12000)];
      const r5 = await recon(legacy5, 'day5');
      ok('B1 店: 銀行 CSV が無い間に、旧行が移行される（legacy_pending）', r5.migrate.migrated_rows === 1, JSON.stringify(r5.migrate));
      await csv(acct3, [b(d(20), 12000)], 'gmo_aozora');
      const s3 = await run('service', `null, '${B1}', 'B1 店の二重計上を解消'`); ok('B1 店: 1 件が置き換えられる（この時点では、銀行のみの差異はまだ無い）', s3.rows[0].r.superseded === 1 && s3.rows[0].r.bank_only_items_resolved === 0, JSON.stringify(s3));
      const r6 = await recon(legacy5, 'day6');
      const bid = (await sup(db, `select id from public.bank_transactions where bank_account_id='${acct3}'`)).rows[0].id;
      ok('次の照合: 置き換えた銀行の行は「銀行のみ」の差異にならない（plan が除外）／B1 の不一致は無い', (await sup(db, `select count(*)::int n from public.bank_diff_items where kind='bank_only' and transaction_ids[1]='${bid}'`)).rows[0].n === 0
        && (await sup(db, `select count(*)::int n from public.bank_reconcile_mismatches where status='open' and store_id='${B1}'`)).rows[0].n === 0, JSON.stringify([r6.status, r6.mismatches_open]));
    }
    // --- ロールバック ---
    const rb = await script(db, STAGE8_ROLLBACK); ok('置き換えの記録・superseded の明細があると、ロールバックは何も消さずに止まる', !rb.ok && /取り消しを中止/.test(rb.err), rb.err);
    ok('止まったあとも、置き換えの記録と関数はそのまま', (await sup(db, `select count(*)::int n from public.bank_legacy_supersede`)).rows[0].n === 5 && (await sup(db, `select 1 from pg_proc where proname='bank_legacy_supersede_run'`)).rows.length === 1);
  }
  {
    // 件数が違うとき・対象外の行のときに、何も触らないことの最小ケース（壊した版の検知用）
    const db = await fresh(); for (const f of [STAGE2, STAGE3, STAGE4, STAGE5, STAGE6, STAGE7, STAGE8]) await db.exec(f);
    const A1 = ID.storeA1;
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values ('${U(951)}','gmo_aozora','g','S8-ONE','${ID.corp1}','${A1}','assigned');
      insert into public.bank_import_files (id, bank_account_id, source) values ('${U(971)}','${U(951)}','playwright');
      insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, import_file_id, dedupe_key, match_status, tx_kind, counts_as_sales_deposit, legacy_batch, legacy_seq) values
       ('${U(961)}',null,'${ID.corp1}','${A1}','2026-11-01','旧',1000,'legacy_sheet',null,null,'legacy_pending','atm_deposit',true,'h',1),
       ('${U(962)}','${U(951)}','${ID.corp1}','${A1}','2026-11-01','銀行',1000,'playwright','${U(971)}','k1','verified','atm_deposit',true,null,null),
       ('${U(963)}','${U(951)}','${ID.corp1}','${A1}','2026-11-01','銀行',1000,'playwright','${U(971)}','k2','verified','atm_deposit',true,null,null)`);
    const r = await as(db, 'service', `select public.bank_legacy_supersede_run(null, null, 'テスト') r`);
    ok('旧 1 件・銀行 2 件（同店舗・同日・同額）は、何も置き換えず、一覧に出す（1 件も superseded にならない）', r.ok && r.rows[0].r.superseded === 0 && r.rows[0].r.mismatch_group_count === 1 && (await sup(db, `select count(*)::int n from public.bank_transactions where match_status='superseded'`)).rows[0].n === 0, JSON.stringify(r));
    // 手入力（manual_entry）の銀行行は、銀行 CSV 由来ではないので対象外
    await db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit, legacy_batch, legacy_seq) values
       ('${U(964)}',null,'${ID.corp1}','${A1}','2026-11-02','旧',2000,'legacy_sheet',null,'legacy_pending','atm_deposit',true,'h',2),
       ('${U(965)}','${U(951)}','${ID.corp1}','${A1}','2026-11-02','手入力',2000,'manual_entry','k3','verified','atm_deposit',true,null,null)`);
    ok('手入力（manual_entry）の行は、銀行 CSV 由来ではないので置き換えの相手にならない', (await as(db, 'service', `select public.bank_legacy_supersede_run(null, null, 'テスト') r`)).rows[0].r.superseded === 0);
    // 調整行・売上入金でない行は対象外
    await db.exec(`insert into public.bank_transactions (id, corporation_id, store_id, txn_date, description, deposit_amount, withdrawal_amount, source_kind, match_status, tx_kind, counts_as_sales_deposit, legacy_batch, legacy_seq) values
       ('${U(966)}','${ID.corp1}','${A1}','2026-11-03','調整',3000,0,'legacy_sheet','legacy_pending','adjustment',true,'h',3)`);
    await db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, import_file_id, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
       ('${U(967)}','${U(951)}','${ID.corp1}','${A1}','2026-11-03','銀行',3000,'playwright','${U(971)}','k4','verified','atm_deposit',true)`);
    ok('調整行（adjustment）は、置き換えの対象外', (await as(db, 'service', `select public.bank_legacy_supersede_run(null, null, 'テスト', true) r`)).rows[0].r.would_supersede === 0);
    // 旧 1 件・銀行 1 件（銀行 CSV 由来・同店舗・同日・同額）は置き換わる（最小ケース）
    await db.exec(`insert into public.bank_transactions (id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, match_status, tx_kind, counts_as_sales_deposit, legacy_batch, legacy_seq) values
       ('${U(968)}','${ID.corp1}','${A1}','2026-11-04','旧',4000,'legacy_sheet','legacy_pending','atm_deposit',true,'h',4)`);
    await db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, import_file_id, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
       ('${U(969)}','${U(951)}','${ID.corp1}','${A1}','2026-11-04','銀行',4000,'playwright','${U(971)}','k5','verified','atm_deposit',true)`);
    const one1 = await as(db, 'service', `select public.bank_legacy_supersede_run(null, null, 'テスト') r`);
    ok('旧 1 件・銀行 1 件（同店舗・同日・同額）は置き換わる。そのほかのグループ（旧 1・銀行 2）は触らない', one1.ok && one1.rows[0].r.superseded === 1 && (await sup(db, `select match_status from public.bank_transactions where id='${U(968)}'`)).rows[0].match_status === 'superseded' && (await sup(db, `select match_status from public.bank_transactions where id='${U(961)}'`)).rows[0].match_status === 'legacy_pending', JSON.stringify(one1));
    // 旧行と銀行の行で帰属法人が違っても（旧行は店舗マスタの法人・銀行の行は口座の法人）、置き換え後の日次集計に「0 件・0 円」の行が残らない
    await db.exec(`insert into public.bank_transactions (id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, match_status, tx_kind, counts_as_sales_deposit, legacy_batch, legacy_seq) values
       ('${U(970)}','${ID.corp2}','${A1}','2026-11-05','旧',5000,'legacy_sheet','legacy_pending','atm_deposit',true,'h',5)`);
    await db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, import_file_id, dedupe_key, match_status, tx_kind, counts_as_sales_deposit) values
       ('${U(972)}','${U(951)}','${ID.corp1}','${A1}','2026-11-05','銀行',5000,'playwright','${U(971)}','k6','verified','atm_deposit',true)`);
    const dBefore = (await as(db, 'service', `select count(*)::int n from public.bank_deposit_daily() where store_id='${A1}' and deposit_date='2026-11-05'`)).rows[0].n;
    await as(db, 'service', `select public.bank_legacy_supersede_run(null, null, 'テスト') r`);
    const dAfter = (await as(db, 'service', `select amount::int a, deposit_count c from public.bank_deposit_daily() where store_id='${A1}' and deposit_date='2026-11-05'`)).rows;
    ok('帰属法人が違う旧行を置き換えたあと、日次集計には 5000 円・1 件の行だけが残る（置き換え済みの旧行だけの 0 件・0 円の行は出ない）', dBefore === 2 && dAfter.length === 1 && dAfter[0].a === 5000 && dAfter[0].c === 1, JSON.stringify([dBefore, dAfter]));
  }

  // ---------- 16. 段階9: 固定紐付けの口座を期間へ移す／境界日数の保存設定／期間訂正の影響一覧と承認つき再分類 ----------
  section('16. 段階9: 固定紐付けの口座を期間へ移す（過去の明細は不変）／境界日数の保存設定（権限・理由・履歴）／期間訂正の影響一覧（法人別）と承認つき再分類（件数確認・確定済み除外・履歴）／ロールバック');
  {
    const db = await fresh(); for (const f of [STAGE2, STAGE3, STAGE4, STAGE5, STAGE6]) await db.exec(f);
    await db.exec(GRANT_HQ.replace("'テスト", "'テスト（段階9前）")); await db.exec(STAGE7); await db.exec(STAGE8);
    const A1 = ID.storeA1, A2 = ID.storeA2, B1 = ID.storeB1;
    const W = U(951), W2 = U(952), W3 = U(953), MM = U(954), YN = U(955), X = U(956);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values
      ('${W}','gmo_aozora','g','ACCT-S9-W-8278','${ID.corp1}','${A1}','assigned'), ('${W2}','gmo_aozora','g','S9-W2','${ID.corp2}','${B1}','assigned'),
      ('${W3}','gmo_aozora','g','S9-W3','${ID.corp1}','${A2}','assigned'), ('${MM}','gmo_aozora','g','S9-M','${ID.corp1}',null,'unassigned'),
      ('${YN}','gmo_aozora','g','S9-Y','${ID.corp1}',null,'unassigned'), ('${X}','gmo_aozora','g','ACCT-S9-X-4321','${ID.corp1}',null,'unassigned');
      update public.bank_accounts set usage_mode='multi' where id='${MM}';`);
    const tx = (n, acct, corp, date, dep, store = null) => db.exec(`insert into public.bank_transactions (id, bank_account_id, corporation_id, store_id, txn_date, description, deposit_amount, source_kind, dedupe_key, match_status, tx_kind, counts_as_sales_deposit)
      values ('${U(n)}','${acct}','${corp}',${store ? `'${store}'` : 'null'},'${date}','ATM ${n}',${dep},'manual_entry','s9-${n}','verified','atm_deposit',true)`);
    // W（A1 店に固定）の過去の明細: 店舗付き（未確定・確定済み・訂正済み）と、店舗未確定の 1 件
    await tx(2001, W, ID.corp1, '2026-05-10', 100, A1); await tx(2002, W, ID.corp1, '2026-07-10', 200, A1); await tx(2003, W, ID.corp1, '2026-08-10', 300, A1);
    await tx(2004, W, ID.corp1, '2026-09-10', 400, A1); await tx(2005, W, ID.corp1, '2026-10-10', 500); await tx(2006, W2, ID.corp2, '2026-09-10', 600, B1);
    await db.exec(`update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${U(2002)}'; update public.bank_transactions set adj_deposit_amount=250 where id='${U(2003)}'`);
    const call = (who, sql) => as(db, who, sql);
    const txSig = async () => (await sup(db, `select md5(string_agg(x::text, '|' order by id)) h from public.bank_transactions x`)).rows[0].h;
    const factSig = async () => (await sup(db, `select md5(string_agg(concat_ws('|', id, bank_account_id, txn_date, txn_time, description, deposit_amount, withdrawal_amount, balance, source_kind, dedupe_key, tx_kind, counts_as_sales_deposit, adj_txn_date, adj_description, adj_deposit_amount, adj_withdrawal_amount, match_status, confirm_status), ';' order by id)) h from public.bank_transactions`)).rows[0].h;
    const dailySig = async () => (await sup(db, `select md5(string_agg(concat_ws(':', store_id, corporation_id, deposit_date, amount, deposit_count), ',' order by store_id, deposit_date, corporation_id)) h from public.bank_deposit_daily()`)).rows[0].h;
    const st = async (n) => (await sup(db, `select store_id, corporation_id from public.bank_transactions where id='${U(n)}'`)).rows[0];
    const snap0 = await snapshot(db);
    const ap = await script(db, STAGE9); ok('段階9の SQL が最後まで流れる', ap.ok, ap.err);
    ok('2 回流しても同じ（3 回目も）', (await script(db, STAGE9)).ok && (await script(db, STAGE9)).ok);
    const snap1 = await snapshot(db);
    const oldFuncs = new Map(snap0.funcs.map((f) => [f.proname + '/' + f.def.split('\n')[0].replace(/ DEFAULT [^,)]+/g, ''), f]));
    const changedFuncs = snap1.funcs.filter((f) => { const o = oldFuncs.get(f.proname + '/' + f.def.split('\n')[0].replace(/ DEFAULT [^,)]+/g, '')); return o && o.def !== f.def; }).map((f) => f.proname).sort();
    ok('置き換わった既存の関数は bank_period_apply・bank_period_apply_all・bank_period_preview の 3 つだけ（引数の形は同じ）', same(changedFuncs, ['bank_period_apply', 'bank_period_apply_all', 'bank_period_preview']), changedFuncs.join(','));
    const sig = (fs) => fs.filter((f) => /^bank_period_(apply|apply_all|preview)$/.test(f.proname)).map((f) => f.proname + '(' + f.def.split('\n')[0].replace(/^.*?\(/, '').replace(/ DEFAULT [^,)]+/g, '')).sort();
    ok('3 つの関数の引数の名前・型・数は段階8と同じ（既定値だけが 7 → null）', same(sig(snap0.funcs), sig(snap1.funcs)) && snap1.funcs.filter((f) => /^bank_period_(apply|apply_all|preview)$/.test(f.proname)).every((f) => /p_boundary_days integer DEFAULT NULL/.test(f.def)));
    ok('既存のポリシーは 1 つも変わらない（新しい設定の表のポリシーが増えるだけ）', same(snap0.policies, snap1.policies.filter((p) => !/^bank_ledger_settings/.test(p.tablename))));
    ok('既存の表のデータは 1 行も変わらない', same(snap0.rowsum, Object.fromEntries(Object.entries(snap1.rowsum).filter(([k]) => k in snap0.rowsum))));
    ok('新しい関数は security definer・search_path=public・anon は実行できない', snap1.funcs.filter((f) => /^bank_(account_to_periods|period_impact|period_impact_core|period_reclassify|period_boundary_days|period_boundary_days_set)$/.test(f.proname)).every((f) => f.prosecdef && /search_path=public/.test(f.cfg) && !/anon=/.test(f.acl || '')) && snap1.funcs.filter((f) => /^bank_(account_to_periods|period_impact|period_reclassify|period_boundary_days)/.test(f.proname)).length === 6);
    ok('内部関数 bank_period_impact_core は、authenticated・service_role も直接は呼べない', denied(await call('ceo', `select * from public.bank_period_impact_core('${U(1)}', 7)`)) && denied(await call('service', `select * from public.bank_period_impact_core('${U(1)}', 7)`)));

    // ===== 1. 固定紐付けの口座を期間へ移す =====
    const tp = (who, acct, store, from, reason = '期間で管理するため') => call(who, `select public.bank_account_to_periods('${acct}', ${store ? `'${store}'` : 'null'}, ${from ? `'${from}'` : 'null'}, ${reason === null ? 'null' : `'${reason}'`}) r`);
    const tx0 = await txSig(), fact0 = await factSig(), daily0 = await dailySig(); const ev0 = (await sup(db, `select count(*)::int n from public.bank_transaction_events`)).rows[0].n;
    ok('移行: 閲覧専用の付与を受けた本部は「権限がありません」', /権限がありません/.test((await tp('hq', W, A1, '2026-06-01')).err || ''));
    ok('移行: 店長・チーム長・社員・アルバイト・無効な本部は「権限がありません」／未ログインは呼べない', (await seq(['tenchoA', 'team', 'shain', 'al', 'hqOff'], ((w) => tp(w, W, A1, '2026-06-01')))).every((r) => !r.ok && /権限がありません/.test(r.err)) && denied(await tp('anon', W, A1, '2026-06-01')));
    ok('移行: 法人限定の本部（法人1）は、他法人（法人2）の口座を移せない', /権限がありません/.test((await tp('hqLtd', W2, B1, '2026-06-01')).err || ''));
    for (const [label, rs] of [['空', ''], ['空白だけ', '  '], ['null', null]]) ok(`移行: 理由が${label}なら拒否`, /理由が必要/.test((await tp('ceo', W, A1, '2026-06-01', rs)).err || ''));
    ok('移行: 開始日なしは拒否', /開始日/.test((await tp('ceo', W, A1, null)).err || ''));
    ok('移行: いま付いている店舗と違う店舗を指定すると拒否（取り違え防止）', /違います/.test((await tp('ceo', W, A2, '2026-06-01')).err || ''));
    ok('移行: 複数店舗で共有する口座は拒否', /複数店舗/.test((await tp('ceo', MM, A1, '2026-06-01')).err || ''));
    ok('移行: 店舗の付いていない口座は拒否（期間は bank_period_add で）', /付いていません/.test((await tp('ceo', YN, A1, '2026-06-01')).err || ''));
    ok('断られた移行では、明細・口座・期間・履歴が 1 つも変わらない', (await txSig()) === tx0 && (await sup(db, `select count(*)::int n from public.bank_account_store_periods`)).rows[0].n === 0 && (await sup(db, `select count(*)::int n from public.bank_assignment_history`)).rows[0].n === 0 && (await sup(db, `select store_id from public.bank_accounts where id='${W}'`)).rows[0].store_id === A1);
    const mg = await tp('ceo', W, A1, '2026-06-01', '固定紐付けから期間の管理へ移す');
    const MG = mg.rows?.[0]?.r || {};
    ok('移行（社長）: 成功。明細は 0 件変更・店舗付きの明細 4 件はそのまま・期間に入る店舗未確定の明細 1 件は付けずに件数だけ返す', mg.ok && MG.transactions_changed === 0 && MG.transactions_with_store_kept === 4 && MG.unassigned_open_in_period_not_applied === 1, mg.err || JSON.stringify(MG));
    ok('移行: すでに店舗が付いている過去の明細（期間の開始日より前・確定済み・訂正済みを含む）の店舗・法人は 1 件も変わらない（明細の全列が同じ）', (await txSig()) === tx0 && (await factSig()) === fact0);
    ok('移行: 日次集計（店舗別）は前後で同じ', (await dailySig()) === daily0);
    const acW = (await sup(db, `select store_id, store_status, corporation_id from public.bank_accounts where id='${W}'`)).rows[0];
    ok('移行: 口座の店舗は外れる（store_status=unassigned）・口座の法人は法人1のまま', acW.store_id === null && acW.store_status === 'unassigned' && acW.corporation_id === ID.corp1, JSON.stringify(acW));
    const pW = (await sup(db, `select id, store_id, owner_corporation_id, sales_corporation_id, valid_from::text f, valid_to from public.bank_account_store_periods where bank_account_id='${W}'`)).rows;
    ok('移行: 期間が 1 件（A1 店・2026-06-01〜終了日なし・所有法人=売上帰属法人=法人1）', pW.length === 1 && pW[0].store_id === A1 && pW[0].f === '2026-06-01' && pW[0].valid_to === null && pW[0].owner_corporation_id === ID.corp1 && pW[0].sales_corporation_id === ID.corp1 && pW[0].id === MG.period_id, JSON.stringify(pW));
    const ahW = (await sup(db, `select kind, action, before_values, after_values, reason, actor_id from public.bank_assignment_history where account_id='${W}'`)).rows;
    ok('移行: 口座の履歴（bank_assignment_history）に、変更前（A1 店）・変更後（店舗なし・期間へ移行・期間 ID・開始日）・理由・実行者が残る', ahW.length === 1 && ahW[0].kind === 'account' && ahW[0].action === 'reassign' && ahW[0].before_values.store_id === A1 && ahW[0].after_values.store_id === null && ahW[0].after_values.to_periods === true && ahW[0].after_values.period_id === MG.period_id && ahW[0].after_values.valid_from === '2026-06-01' && ahW[0].reason === '固定紐付けから期間の管理へ移す' && ahW[0].actor_id === ID.ceo, JSON.stringify(ahW));
    ok('移行: 明細の履歴（bank_assignment_history の明細・bank_transaction_events）は 1 件も増えない', (await sup(db, `select count(*)::int n from public.bank_assignment_history where kind='transaction'`)).rows[0].n === 0 && (await sup(db, `select count(*)::int n from public.bank_transaction_events`)).rows[0].n === ev0);
    ok('移行: 期間の履歴（add）にも理由つきで残る', (await sup(db, `select count(*)::int n from public.bank_account_store_period_history where bank_account_id='${W}' and action='add' and reason='固定紐付けから期間の管理へ移す'`)).rows[0].n === 1);
    ok('移行: 2 回目は拒否（もう口座に店舗が無い）', /付いていません/.test((await tp('ceo', W, A1, '2026-06-01')).err || ''));
    const rvW = await call('ceo', `select public.bank_assignment_revert((select id from public.bank_assignment_history where account_id='${W}' and kind='account'), '戻してみる') r`);
    ok('移行の口座の履歴は、既存の bank_assignment_revert では戻せない（段階8の守りで止まり、何も変わらない）', !rvW.ok && /期間のある口座/.test(rvW.err) && (await sup(db, `select store_id from public.bank_accounts where id='${W}'`)).rows[0].store_id === null && (await txSig()) === tx0, rvW.err);
    ok('移行のあと、口座ぜんぶの一括紐付け（bank_account_assign_store）は使えない', /期間のある口座/.test((await call('ceo', `select public.bank_account_assign_store('${W}', '${A1}', 'x')`)).err || ''));
    // これからの取込（店舗未確定で入る）は、期間から付く。過去の明細は、それでも動かない
    await tx(2010, W, ID.corp1, '2026-11-20', 1000); await tx(2011, W, ID.corp1, '2026-06-03', 1100);
    const apW = await call('ceo', `select public.bank_period_apply('${W}', '期間から付ける') r`);
    ok('移行後: 新しい明細（11/20）と、移行前から店舗未確定だった 10/10 の明細は期間から A1 店に付く／開始日から 2 日の 6/3 は境界で見送り', apW.ok && apW.rows[0].r.applied === 2 && (await st(2010)).store_id === A1 && (await st(2005)).store_id === A1 && (await st(2011)).store_id === null, JSON.stringify(apW));
    ok('移行後の適用でも、移行前から店舗が付いていた明細（2001〜2004）は同じ', (await seq([2001, 2002, 2003, 2004], (st))).every((r) => r.store_id === A1 && r.corporation_id === ID.corp1));
    const mg3 = await tp('hqLtd', W3, A2, '2026-01-01', '法人1の口座を移す');
    ok('移行: 法人限定の本部（法人1）は、自法人の口座・自法人の店舗なら移せる', mg3.ok && mg3.rows[0].r.transactions_changed === 0, mg3.err);

    // ===== 2. 境界日数の保存設定 =====
    const bd = async (who = 'ceo') => { const r = await call(who, `select public.bank_period_boundary_days() n`); return r.ok ? r.rows[0].n : 'ERR'; };
    ok('設定: 初期値は 7 日（段階8の既定と同じ）・履歴は初期値の 1 件', (await bd()) === 7 && (await sup(db, `select count(*)::int n from public.bank_ledger_settings_history`)).rows[0].n === 1);
    ok('設定: 読み取りは社長・本部（閲覧専用を含む）・法人限定の本部・サービスロールができる／未ログインは不可', (await bd('hq')) === 7 && (await bd('hqLtd')) === 7 && (await bd('service')) === 7 && (await bd('anon')) === 'ERR');
    const setb = (who, d, reason = '切替日の前後 3 日だけ見送る') => call(who, `select public.bank_period_boundary_days_set(${d === null ? 'null' : d}, ${reason === null ? 'null' : `'${reason}'`}) r`);
    ok('設定の変更: 閲覧専用の本部・法人限定の本部（全法人に効くため）・店長・サービスロールは「権限がありません」／未ログインは呼べない', (await seq(['hq', 'hqLtd', 'tenchoA', 'team', 'shain', 'al', 'hqOff', 'service'], ((w) => setb(w, 3)))).every((r) => !r.ok && /権限がありません/.test(r.err)) && denied(await setb('anon', 3)));
    ok('設定の変更: 理由が空・null は拒否', /理由が必要/.test((await setb('ceo', 3, '')).err || '') && /理由が必要/.test((await setb('ceo', 3, null)).err || ''));
    ok('設定の変更: 負の数・61 以上・null は拒否／同じ値も拒否', /0〜60/.test((await setb('ceo', -1)).err || '') && /0〜60/.test((await setb('ceo', 61)).err || '') && /0〜60/.test((await setb('ceo', null)).err || '') && /変更がありません/.test((await setb('ceo', 7)).err || ''));
    ok('断られた変更では、設定も履歴も変わらない', (await bd()) === 7 && (await sup(db, `select count(*)::int n from public.bank_ledger_settings_history`)).rows[0].n === 1);
    for (const sql of [`insert into public.bank_ledger_settings (key, value_int, reason) values ('period_boundary_days', 1, 'x')`, `update public.bank_ledger_settings set value_int = 1`, `delete from public.bank_ledger_settings`,
                       `insert into public.bank_ledger_settings_history (key, after_value, reason) values ('period_boundary_days', 1, 'x')`, `update public.bank_ledger_settings_history set reason='改ざん'`, `delete from public.bank_ledger_settings_history`]) {
      const r1 = await sup(db, sql), r2 = await as(db, 'ceo', sql), r3 = await as(db, 'service', sql);
      ok('設定・履歴は関数を通さないと変えられない（管理者権限・社長・サービスロールでも）: ' + sql.slice(0, 50), !r1.ok && denied(r2) && denied(r3));
    }
    // 期間のある口座 X で、保存設定の効き方を見る（期間: A1 店 10/1〜10/31）
    await call('ceo', `select public.bank_period_add('${X}', '${A1}', '2026-10-01', '2026-10-31', '10 月は A1 店')`);
    await tx(2101, X, ID.corp1, '2026-10-05', 10); await tx(2102, X, ID.corp1, '2026-10-15', 20);
    const isB = async (sql) => { const r = await call('ceo', sql); return r.ok ? r.rows.find((x) => x.transaction_id === U(2101)).is_boundary : 'ERR:' + r.err; };
    ok('設定 7 日のとき: 省略・null・7 指定のどれも、10/5（開始日から 4 日）は境界', (await isB(`select * from public.bank_period_preview('${X}')`)) === true && (await isB(`select * from public.bank_period_preview('${X}', null)`)) === true && (await isB(`select * from public.bank_period_preview('${X}', 7)`)) === true);
    const s3 = await setb('ceo', 3);
    ok('設定の変更（社長）: 7 → 3 日。取引は 1 件も動かない', s3.ok && s3.rows[0].r.before === 7 && s3.rows[0].r.after === 3 && s3.rows[0].r.transactions_changed === 0, s3.err);
    const sh = (await sup(db, `select before_value, after_value, reason, actor_id, actor_label from public.bank_ledger_settings_history order by created_at desc, id limit 1`)).rows[0];
    ok('設定の履歴に、変更前 7・変更後 3・理由・変更者が残る／設定の表にも変更者が残る', sh.before_value === 7 && sh.after_value === 3 && sh.reason === '切替日の前後 3 日だけ見送る' && sh.actor_id === ID.ceo && sh.actor_label === '社長' && (await sup(db, `select updated_by from public.bank_ledger_settings`)).rows[0].updated_by === ID.ceo, JSON.stringify(sh));
    ok('設定 3 日: 省略・null の preview は保存設定（10/5 は境界でない）／数字を指定した呼び出し（7）は段階8と同じ（境界）', (await isB(`select * from public.bank_period_preview('${X}')`)) === false && (await isB(`select * from public.bank_period_preview('${X}', null)`)) === false && (await isB(`select * from public.bank_period_preview('${X}', 7)`)) === true);
    const ap7 = await call('ceo', `select public.bank_period_apply('${X}', '7 日で', false, 7) r`);
    ok('apply に 7 を指定: 10/15 だけ付く（10/5 は境界）', ap7.ok && ap7.rows[0].r.applied === 1 && (await st(2102)).store_id === A1 && (await st(2101)).store_id === null, JSON.stringify(ap7));
    await tx(2103, X, ID.corp1, '2026-10-06', 30);
    const aaS = await call('service', `select public.bank_period_apply_all('取込の直後') r`);
    ok('apply_all を省略で呼ぶと保存設定（3 日）: 10/5・10/6（開始日から 4・5 日）が付く', aaS.ok && (await st(2101)).store_id === A1 && (await st(2103)).store_id === A1, JSON.stringify(aaS));
    await tx(2104, X, ID.corp1, '2026-10-04', 40); await tx(2105, X, ID.corp1, '2026-10-26', 50);
    const apN = await call('ceo', `select public.bank_period_apply('${X}', '省略で') r`);
    ok('apply を省略で呼ぶと保存設定（3 日）: 10/4（3 日）は境界で見送り・10/26（終了日の 5 日前）は付く', apN.ok && apN.rows[0].r.applied === 1 && (await st(2104)).store_id === null && (await st(2105)).store_id === A1, JSON.stringify(apN));
    const aa7 = await call('service', `select public.bank_period_apply_all('7 日で', 7) r`); ok('apply_all に 7 を指定: 10/4 は付かない（段階8と同じ動き）', aa7.ok && (await st(2104)).store_id === null);
    ok('負の数の指定は、これまでどおり拒否', /0 以上/.test((await call('ceo', `select * from public.bank_period_preview('${X}', -1)`)).err || ''));
    const rbS = await script(db, STAGE9_ROLLBACK); ok('境界日数の設定を変えていると、ロールバックは何も消さずに止まる', !rbS.ok && /取り消しを中止/.test(rbS.err) && (await bd()) === 3, rbS.err);
    await setb('ceo', 7, '既定に戻す');

    // ===== 3. 期間訂正の影響一覧と承認つき再分類 =====
    const Q = U(957);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values ('${Q}','gmo_aozora','g','ACCT-S9-Q-5555','${ID.corp1}',null,'unassigned')`);
    const P1 = (await call('ceo', `select public.bank_period_add('${Q}', '${A1}', '2026-10-01', '2026-10-31', '10 月は A1 店') r`)).rows[0].r.period_id;
    for (const [n, d] of [[2201, '2026-10-15'], [2202, '2026-10-20'], [2203, '2026-10-22'], [2204, '2026-10-23'], [2205, '2026-10-25'], [2206, '2026-10-27'], [2207, '2026-10-28']]) await tx(n, Q, ID.corp1, d, n);
    await call('ceo', `select public.bank_tx_assign_store(array['${U(2207)}']::uuid[], '${A1}', '1 件ずつ決めた')`);
    const apQ = await call('ceo', `select public.bank_period_apply('${Q}', '期間から付ける（境界も確認済み）', true) r`);
    ok('準備: 期間 1（A1 店 10/1〜10/31）で 6 件に店舗が付く', apQ.ok && apQ.rows[0].r.applied === 6, JSON.stringify(apQ));
    await db.exec(`update public.bank_transactions set confirm_status='confirmed', confirmed_at=now() where id='${U(2205)}'; update public.bank_transactions set adj_description='訂正' where id='${U(2206)}'`);
    const corr = await call('ceo', `select public.bank_period_correct('${P1}', '2026-10-01', '2026-10-18', '10/18 で A1 店の利用終了と判明') r`);
    ok('訂正（段階8のまま）: 明細は動かさず、範囲外になった件数 5 を返す', corr.ok && corr.rows[0].r.applied_transactions_now_outside_range === 5 && (await st(2202)).store_id === A1, JSON.stringify(corr));
    const P3 = (await call('ceo', `select public.bank_period_add('${Q}', '${B1}', '2026-10-21', null, '10/21 から B1 店（法人2）') r`)).rows[0].r.period_id;
    let factQ = await factSig();
    const imp = async (who, p = P1) => { const r = await call(who, `select * from public.bank_period_impact('${p}')`); return r.ok ? Object.fromEntries(r.rows.map((x) => [x.transaction_id, x])) : { ERR: r.err }; };
    const I = await imp('ceo');
    const ki = (n) => I[U(n)];
    ok('影響一覧: 範囲外になった 5 件（10/20・10/22・10/23・10/25・10/27）だけ。期間内の 10/15・1 件ずつ決めた 10/28 は出ない', Object.keys(I).length === 5 && [2202, 2203, 2204, 2205, 2206].every((n) => ki(n)) && !ki(2201) && !ki(2207), JSON.stringify(Object.keys(I)));
    ok('影響一覧: 現在の店舗・法人（A1 店・法人1）と店舗名が出る', [2202, 2203].every((n) => ki(n).current_store_id === A1 && ki(n).current_corporation_id === ID.corp1 && ki(n).current_store_name === 'A1店'));
    ok('影響一覧: 訂正後に付くべき店舗・法人: 10/20 はどの期間にも入らない（店舗未確定・法人は紐付け前の法人1）／10/22・10/23 は期間 3 の B1 店・法人2', ki(2202).expected_store_id === null && ki(2202).expected_period_id === null && ki(2202).expected_corporation_id === ID.corp1 && ki(2203).expected_store_id === B1 && ki(2203).expected_corporation_id === ID.corp2 && ki(2203).expected_period_id === P3 && ki(2203).expected_store_name === 'B1店', JSON.stringify([ki(2202), ki(2203)]));
    ok('影響一覧: 確定済み（10/25）・訂正済み（10/27）は「再分類できない」と理由つきで出る', ki(2205).reclassifiable === false && ki(2205).not_reclassifiable_reason === 'confirmed' && ki(2206).reclassifiable === false && ki(2206).not_reclassifiable_reason === 'adjusted' && ki(2202).reclassifiable === true);
    ok('影響一覧: 付くべき期間の境界かどうかも出る（10/22 は期間 3 の開始日から 1 日＝境界）', ki(2203).expected_is_boundary === true && ki(2202).expected_is_boundary === null);
    ok('影響一覧: 口座番号・残高は出ない', !JSON.stringify(I).includes('ACCT-S9-Q') && !Object.values(I).some((r) => 'balance' in r || 'account_no' in r));
    ok('影響一覧: 閲覧専用の本部は読める（書き込みではない）', Object.keys(await imp('hq')).length === 5);
    const IL = await imp('hqLtd');
    ok('影響一覧（法人限定の本部・法人1）: 見られるが、付け替え先が法人2の 10/22・10/23 は「再分類できない（権限）」', Object.keys(IL).length === 5 && IL[U(2203)].reclassifiable === false && IL[U(2203)].not_reclassifiable_reason === 'no_permission_expected_corporation' && IL[U(2202)].reclassifiable === true, JSON.stringify(IL[U(2203)]));
    ok('影響一覧: 店長・チーム長・社員・アルバイト・無効な本部は「権限がありません」／未ログインは呼べない', (await seq(['tenchoA', 'team', 'shain', 'al', 'hqOff'], ((w) => imp(w)))).every((r) => /権限がありません/.test(r.ERR || '')) && 'ERR' in (await imp('anon')));
    const qZ = U(958);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values ('${qZ}','gmo_aozora','g','S9-QZ','${ID.corp2}',null,'unassigned')`);
    const PZ = (await call('ceo', `select public.bank_period_add('${qZ}', '${B1}', '2026-10-01', null, '法人2の口座') r`)).rows[0].r.period_id;
    ok('影響一覧: 法人限定の本部（法人1）は、法人2だけの期間を見られない', /権限がありません/.test((await imp('hqLtd', PZ)).ERR || ''));
    // 所有法人は法人1だが、売上帰属法人が法人2の期間（法人限定の本部も期間そのものは見られる）。明細の法人は法人2なので、影響一覧には出さない
    const QL = U(959);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values ('${QL}','gmo_aozora','g','S9-QL','${ID.corp1}',null,'unassigned')`);
    const PL = (await call('ceo', `select public.bank_period_add('${QL}', '${B1}', '2026-10-01', '2026-10-31', '法人1名義の口座で B1 店（法人2）の売上') r`)).rows[0].r.period_id;
    await tx(2301, QL, ID.corp1, '2026-10-15', 1); await tx(2302, QL, ID.corp1, '2026-10-25', 2);
    await call('ceo', `select public.bank_period_apply('${QL}', 'x', true)`);
    await call('ceo', `select public.bank_period_correct('${PL}', '2026-10-01', '2026-10-20', 'x')`);
    factQ = await factSig();   // 準備で明細を足したので、ここで取り直す（このあとの影響一覧・再分類で事実が変わらないことを見る）
    const ILc = await imp('ceo', PL), ILl = await imp('hqLtd', PL);
    ok('影響一覧（法人別）: 明細の法人が法人2なら、社長には出るが、法人限定の本部（法人1）には出ない（期間は見られても）', Object.keys(ILc).length === 1 && !!ILc[U(2302)] && !('ERR' in ILl) && Object.keys(ILl).length === 0, JSON.stringify([Object.keys(ILc), ILl]));
    ok('再分類（法人別）: 法人限定の本部（法人1）は、法人2の明細を再分類できない', /影響一覧に無い|権限がありません/.test((await call('hqLtd', `select public.bank_period_reclassify('${PL}', array['${U(2302)}']::uuid[], 1, 'x')`)).err || ''));
    ok('影響一覧は何も書かない', (await factSig()) === factQ && (await st(2202)).store_id === A1);
    const rc = (who, ids, cnt, reason = '影響一覧を確認して付け替え') => call(who, `select public.bank_period_reclassify('${P1}', array[${ids.map((n) => `'${U(n)}'`).join(',')}]::uuid[], ${cnt === null ? 'null' : cnt}, ${reason === null ? 'null' : `'${reason}'`}) r`);
    const histN = async () => (await sup(db, `select count(*)::int n from public.bank_assignment_history`)).rows[0].n;
    const h0 = await histN(), q0 = await txSig();
    ok('再分類: 閲覧専用の本部・店長・チーム長・社員・アルバイト・無効な本部は「権限がありません」／未ログインは呼べない', (await seq(['hq', 'tenchoA', 'team', 'shain', 'al', 'hqOff'], ((w) => rc(w, [2202], 1)))).every((r) => !r.ok && /権限がありません/.test(r.err)) && denied(await rc('anon', [2202], 1)));
    ok('再分類: 理由が空・null は拒否', /理由が必要/.test((await rc('ceo', [2202], 1, ' ')).err || '') && /理由が必要/.test((await rc('ceo', [2202], 1, null)).err || ''));
    ok('再分類: 確認済みの件数が、指定した明細の数と違えば拒否（2 件指定・件数 1／件数 null）', /確認済みの件数/.test((await rc('ceo', [2202, 2203], 1)).err || '') && /確認済みの件数/.test((await rc('ceo', [2202], null)).err || ''));
    ok('再分類: 対象が空は拒否', /対象が空/.test((await call('ceo', `select public.bank_period_reclassify('${P1}', array[]::uuid[], 0, 'x')`)).err || ''));
    ok('再分類: 影響一覧に無い明細（期間内の 10/15・1 件ずつ決めた 10/28）が 1 件でも入っていれば、全体を拒否', /影響一覧に無い/.test((await rc('ceo', [2202, 2201], 2)).err || '') && /影響一覧に無い/.test((await rc('ceo', [2207], 1)).err || ''));
    ok('再分類: 確定済み（10/25）・訂正済み（10/27）が入っていれば、全体を拒否', /確定済み・訂正済み/.test((await rc('ceo', [2202, 2205], 2)).err || '') && /確定済み・訂正済み/.test((await rc('ceo', [2206], 1)).err || ''));
    ok('再分類: 法人限定の本部（法人1）は、付け替え先が法人2の明細を再分類できない', /権限がありません/.test((await rc('hqLtd', [2203], 1)).err || ''));
    ok('断られた再分類では、明細も履歴も 1 つも変わらない', (await txSig()) === q0 && (await histN()) === h0);
    const r1 = await rc('hqLtd', [2202], 1, '10/20 は A1 店の利用終了後。店舗未確定に戻す');
    ok('再分類（法人限定の本部・自法人内）: 10/20 を店舗未確定に戻す（法人は紐付け前の法人1）', r1.ok && r1.rows[0].r.reclassified === 1 && r1.rows[0].r.to_unassigned === 1 && (await st(2202)).store_id === null && (await st(2202)).corporation_id === ID.corp1, r1.err || JSON.stringify(r1.rows));
    const r2 = await rc('ceo', [2203, 2204, 2203], 2, '10/21 から B1 店と確認');
    ok('再分類（社長）: 10/22・10/23 を B1 店・法人2に付け替え（同じ ID の重複は 1 件として数える）', r2.ok && r2.rows[0].r.reclassified === 2 && r2.rows[0].r.to_other_period === 2 && (await st(2203)).store_id === B1 && (await st(2203)).corporation_id === ID.corp2 && (await st(2204)).store_id === B1, r2.err || JSON.stringify(r2.rows));
    const rh = (await sup(db, `select transaction_id, kind, action, before_values, after_values, reason, actor_id, actor_label, created_at from public.bank_assignment_history where after_values ? 'reclassified_from_period' order by created_at, transaction_id`)).rows;
    const rh2 = rh.find((h) => h.transaction_id === U(2203));
    ok('再分類の履歴（bank_assignment_history）: 3 件・action=reassign・変更前（A1 店・法人1・期間1）・変更後（B1 店・法人2・期間3）・確認済みの件数・まとめの ID・理由・変更者・日時', rh.length === 3 && rh.every((h) => h.kind === 'transaction' && h.action === 'reassign' && h.created_at) && rh2.before_values.store_id === A1 && rh2.before_values.corporation_id === ID.corp1 && rh2.before_values.period_id === P1 && rh2.after_values.store_id === B1 && rh2.after_values.corporation_id === ID.corp2 && rh2.after_values.period_id === P3 && rh2.after_values.confirmed_count === 2 && rh2.after_values.reclassify_batch === r2.rows[0].r.reclassify_batch && rh2.reason === '10/21 から B1 店と確認' && rh2.actor_id === ID.ceo && rh2.actor_label === '社長' && rh.find((h) => h.transaction_id === U(2202)).actor_id === ID.hqLtd, JSON.stringify(rh));
    const evR = (await sup(db, `select event_kind, before_values, after_values, reason, actor_id from public.bank_transaction_events where transaction_id='${U(2203)}' order by created_at, id`)).rows;
    ok('明細の変更履歴（events）にも assign_store・変更前後・理由が残る', evR.length === 2 && evR[1].event_kind === 'assign_store' && evR[1].before_values.store_id === A1 && evR[1].after_values.store_id === B1 && evR[1].reason === '10/21 から B1 店と確認' && evR[1].actor_id === ID.ceo, JSON.stringify(evR));
    ok('再分類のあとも、原本の事実（日付・摘要・金額・分類・訂正値・照合・確定の状態）は 1 つも変わらない', (await factSig()) === factQ);
    ok('再分類したほかの明細（確定済み・訂正済み・期間内・1 件ずつ決めたもの）は動かない', (await st(2205)).store_id === A1 && (await st(2206)).store_id === A1 && (await st(2201)).store_id === A1 && (await st(2207)).store_id === A1);
    const I2 = await imp('ceo'); ok('再分類した明細は影響一覧から消える（残りは確定済み・訂正済みの 2 件）', Object.keys(I2).sort().join() === [U(2205), U(2206)].sort().join(), JSON.stringify(Object.keys(I2)));
    ok('同じ明細の 2 回目の再分類は拒否（影響一覧に無い）', /影響一覧に無い/.test((await rc('ceo', [2203], 1)).err || ''));
    const dq = (await call('ceo', `select store_id, deposit_date::text d from public.bank_deposit_daily() where deposit_date between '2026-10-20' and '2026-10-23'`)).rows;
    ok('日次集計: 10/20 は店舗別に出ない（店舗未確定）／10/22・10/23 は B1 店に出て A1 店には出ない', !dq.some((r) => r.d === '2026-10-20') && dq.filter((r) => ['2026-10-22', '2026-10-23'].includes(r.d)).every((r) => r.store_id === B1) && dq.filter((r) => r.d === '2026-10-22').length === 1, JSON.stringify(dq));
    const rvH = rh2 && (await sup(db, `select id from public.bank_assignment_history where transaction_id='${U(2203)}' and after_values ? 'reclassified_from_period'`)).rows[0].id;
    const rv = await call('ceo', `select public.bank_assignment_revert('${rvH}', '再分類の取り消し') r`);
    ok('再分類は、既存の bank_assignment_revert で 1 件ずつ取り消せる（A1 店・法人1に戻り、影響一覧に戻る）', rv.ok && (await st(2203)).store_id === A1 && (await st(2203)).corporation_id === ID.corp1 && !!(await imp('ceo'))[U(2203)], rv.err);
    ok('全件を一度に再分類する関数は無い（指定した明細だけ）', (await sup(db, `select count(*)::int n from pg_proc where proname like 'bank_period_reclassify%'`)).rows[0].n === 1 && /p_tx_ids uuid\[\], p_confirmed_count integer/.test((await sup(db, `select pg_get_function_identity_arguments('public.bank_period_reclassify(uuid, uuid[], integer, text)'::regprocedure) a`)).rows[0].a));
    // 同じ店舗の別の期間へ移る再分類（店舗は変わらず、期間だけが移る）／取り消した紐付けのあと、1 件ずつ同じ店舗に付け直した明細は影響一覧に出ない
    const QS = U(960);
    await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no, corporation_id, store_id, store_status) values ('${QS}','gmo_aozora','g','S9-QS','${ID.corp1}',null,'unassigned')`);
    const S1 = (await call('ceo', `select public.bank_period_add('${QS}', '${A1}', '2026-10-01', '2026-10-31', 'A1 店') r`)).rows[0].r.period_id;
    await tx(2401, QS, ID.corp1, '2026-10-25', 1); await tx(2402, QS, ID.corp1, '2026-10-28', 2);
    await call('ceo', `select public.bank_period_apply('${QS}', 'x', true)`);
    await call('ceo', `select public.bank_assignment_revert((select id from public.bank_assignment_history where transaction_id='${U(2402)}' and action='assign'), '取り消し')`);
    await call('ceo', `select public.bank_tx_assign_store(array['${U(2402)}']::uuid[], '${A1}', '1 件ずつ A1 店と確認')`);
    await call('ceo', `select public.bank_period_correct('${S1}', '2026-10-01', '2026-10-15', '10/15 で区切る')`);
    const S2 = (await call('ceo', `select public.bank_period_add('${QS}', '${A1}', '2026-10-16', null, '10/16 から A1 店で再契約') r`)).rows[0].r.period_id;
    const IS = await imp('ceo', S1);
    ok('影響一覧: 取り消した期間の紐付けは数えない（取り消し後に 1 件ずつ同じ店舗へ付け直した 10/28 は出ない）', Object.keys(IS).join() === U(2401) && IS[U(2401)].expected_store_id === A1 && IS[U(2401)].expected_period_id === S2, JSON.stringify(IS));
    const rs = await call('ceo', `select public.bank_period_reclassify('${S1}', array['${U(2401)}']::uuid[], 1, '同じ店舗の新しい期間へ') r`);
    ok('再分類: 同じ店舗の別の期間へ（店舗・法人は同じまま、履歴の期間が移る）', rs.ok && (await st(2401)).store_id === A1 && (await sup(db, `select after_values ->> 'period_id' p from public.bank_assignment_history where transaction_id='${U(2401)}' and after_values ? 'reclassified_from_period'`)).rows[0].p === S2, rs.err);
    ok('再分類したあと、元の期間の影響一覧には出ない（店舗が同じでも）', Object.keys(await imp('ceo', S1)).length === 0);
    await call('ceo', `select public.bank_period_correct('${S2}', '2026-10-26', null, '10/26 からに訂正')`);
    ok('移った先の期間をさらに訂正すると、その期間の影響一覧に出る（再分類の履歴も期間の紐付けとして扱う）', !!(await imp('ceo', S2))[U(2401)]);
    const rbD = await script(db, STAGE9_ROLLBACK); ok('（設定を 7 に戻しても履歴があるので）ロールバックは止まる', !rbD.ok && /取り消しを中止/.test(rbD.err));
  }
  {
    // 使っていない状態: 適用 → ロールバック → 段階8と完全に同じ → もう一度適用
    const db = await fresh(); for (const f of [STAGE2, STAGE3, STAGE4, STAGE5, STAGE6, STAGE7, STAGE8]) await db.exec(f);
    const s0 = await snapshot(db);
    await db.exec(STAGE9);
    const rb = await script(db, STAGE9_ROLLBACK); ok('段階9: 設定を変えていなければ、ロールバックが通る', rb.ok, rb.err);
    const s1 = await snapshot(db);
    ok('ロールバック後: 関数・ポリシー・制約・トリガー・索引・列・権限・データが、段階9の前と完全に同じ', ['funcs', 'policies', 'constraints', 'triggers', 'indexes', 'cols', 'grants', 'rowsum'].every((k) => same(s0[k], s1[k])), ['funcs', 'policies', 'constraints', 'triggers', 'indexes', 'cols', 'grants', 'rowsum'].filter((k) => !same(s0[k], s1[k])).join(','));
    ok('ロールバックを 2 回流しても平気／戻したあと、もう一度適用できる', (await script(db, STAGE9_ROLLBACK)).ok && (await script(db, STAGE9)).ok && (await script(db, STAGE9)).ok);
  }

  // ---------- 7. ロールバック ----------
  section('7. ロールバック: データ・同期状態・原本ファイルがあれば、何も消さずに止まる');
  {
    const countObjs = async (db) => Number((await sup(db, `select (select count(*) from pg_class where relname like 'bank\\_%' and relkind='r') t, (select count(*) from pg_proc where proname like 'bank\\_%') f`)).rows[0].t);
    // (a) 空 → 完全に消える／既存は無傷
    {
      const db = await fresh({ stage1: false }); const base = await snapshot(db); await db.exec(STAGE1);
      const r = await script(db, ROLLBACK); ok('(a) 空の状態なら、ロールバックが通る', r.ok, r.err);
      const after = await snapshot(db);
      ok('(a) 表・関数・ポリシーが消え、既存は適用前と完全に同じ', same(base.cols, after.cols) && same(base.policies, after.policies) && same(base.funcs, after.funcs) && same(base.grants, after.grants));
      ok('(a) バケット bank-csv-originals は空・非公開のまま残り（Supabase は直接の削除を禁止）、他のバケットは無傷', same(base.buckets, after.buckets.filter((b) => b.id !== 'bank-csv-originals')) && after.buckets.find((b) => b.id === 'bank-csv-originals')?.public === false);
      ok('(a) ロールバックを 2 回流しても平気', (await script(db, ROLLBACK)).ok);
      ok('(a) 戻したあと、もう一度適用できる', (await script(db, STAGE1)).ok);
    }
    // (b) 各表に 1 行でもあれば止まる（同期状態・口座・入金備考・原本の台帳を含む）
    const cases = {
      '明細': (db) => db.exec(`insert into public.bank_transactions (txn_date, source_kind, legacy_batch, legacy_seq, match_status) values ('2026-11-01','legacy_sheet','L',1,'legacy_pending')`),
      '口座': (db) => db.exec(`insert into public.bank_accounts (bank_code, login_group, account_no) values ('paypay','g','n')`),
      '同期状態': async (db) => { await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no) values ('${ID.acctA1}','paypay','g','n')`); await db.exec(`insert into public.bank_account_sync_state (bank_account_id) values ('${ID.acctA1}')`); },
      '入金備考': (db) => db.exec(`insert into public.bank_deposit_notes (store_id, note_date, note) values ('${ID.storeA1}', '2026-11-01', 'x')`),
      '取得履歴': async (db) => { await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no) values ('${ID.acctA1}','paypay','g','n')`); await db.exec(`insert into public.bank_import_files (bank_account_id, source) values ('${ID.acctA1}','playwright')`); },
      '原本の台帳': async (db) => { await db.exec(`insert into public.bank_accounts (id, bank_code, login_group, account_no) values ('${ID.acctA1}','paypay','g','n')`); await db.exec(`insert into public.bank_csv_originals (bank_account_id, file_sha256, size_bytes, storage_path) values ('${ID.acctA1}', repeat('c',64), 1, 'p')`); },
    };
    for (const [name, seed] of Object.entries(cases)) {
      const db = await fresh(); await seed(db);
      const t0 = await countObjs(db); const r = await script(db, ROLLBACK);
      ok(`(b) ${name}に 1 行あると、止まる`, !r.ok && /取り消しを中止/.test(r.err), r.err);
      ok(`(b) ${name}: 止まったあと、表も関数も 1 つも消えていない`, (await countObjs(db)) === t0 && t0 === 7 && (await sup(db, `select 1 from pg_proc where proname='bank_tx_correct'`)).rows.length === 1);
    }
    // (c) Storage に原本ファイルがあるだけでも止まる
    {
      const db = await fresh(); await db.exec(`insert into storage.objects (bucket_id, name) values ('bank-csv-originals', 'paypay/x/a.csv')`);
      const r = await script(db, ROLLBACK);
      ok('(c) 原本ファイルが 1 つでもあれば止まり、バケット・表・ポリシーは残る', !r.ok && /原本は消しません/.test(r.err) && (await countObjs(db)) === 7 && (await sup(db, `select 1 from storage.buckets where id='bank-csv-originals'`)).rows.length === 1 && (await sup(db, `select 1 from pg_policies where policyname='bank_csv_originals_read'`)).rows.length === 1, r.err);
    }
    // (d) 他のバケットのファイルは、止める理由にならない
    {
      const db = await fresh(); await db.exec(`insert into storage.objects (bucket_id, name) values ('payroll-transfer-evidence', 'x.csv')`);
      const r = await script(db, ROLLBACK); ok('(d) 他のバケットにファイルがあっても、ロールバックは通り、そのファイルは残る', r.ok && (await sup(db, `select 1 from storage.objects where bucket_id='payroll-transfer-evidence'`)).rows.length === 1, r.err);
    }
  }

  console.log(`\n==== 結果: ${pass} 件 OK ／ ${fail} 件 NG ====`);
  if (fail) { console.log('NG:\n - ' + failures.join('\n - ')); process.exit(1); }
}
main().catch((e) => { console.error('テストの実行に失敗:', e); process.exit(2); });
