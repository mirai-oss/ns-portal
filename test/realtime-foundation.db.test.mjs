// PGlite で土台SQLを検証（realtime スキーマは本番の形を模した最小のスタブ）
// 実行: PGLITE_PATH=<pglite の index.js> node --test test/realtime-foundation.db.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { PGlite } = await import(process.env.PGLITE_PATH || "@electric-sql/pglite");

const SQL = readFileSync(new URL("../supabase/2026-12-12_realtime_foundation.sql", import.meta.url), "utf8");
const RB = readFileSync(new URL("../supabase/2026-12-12_realtime_foundation_ROLLBACK.sql", import.meta.url), "utf8");

async function fresh({ sendFails = false } = {}) {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create schema realtime;
    create table realtime.messages (id serial primary key, topic text, extension text, event text, payload jsonb, private boolean);
    alter table realtime.messages enable row level security;
    create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
    create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
      language plpgsql as $$ begin
        ${sendFails ? "raise exception 'boom';" : "insert into realtime.messages(topic, extension, event, payload, private) values (topic, 'broadcast', event, payload, private);"}
      end $$;
    grant usage on schema realtime to authenticated, anon;
    grant select on realtime.messages to authenticated, anon;
    create table public.t (id int primary key, v text);
  `);
  await db.exec(SQL);
  return db;
}
const count = async (db, w = "true") => (await db.query(`select count(*)::int c from realtime.messages where ${w}`)).rows[0].c;

test("文単位: 1回のINSERT/UPDATE/DELETE文につき合図1つ・中身は空", async () => {
  const db = await fresh();
  await db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks')`);
  await db.exec(`insert into t select g, 'x' from generate_series(1,500) g`); // 500行でも1文
  assert.equal(await count(db), 1);
  await db.exec(`update t set v='y'`);
  await db.exec(`delete from t where id<=10`);
  assert.equal(await count(db), 3);
  const r = (await db.query(`select distinct topic, event, payload::text p, private from realtime.messages`)).rows;
  assert.deepEqual(r, [{ topic: "ns:tasks", event: "changed", p: "{}", private: true }]);
});

test("合図の失敗で元の保存を止めない", async () => {
  const db = await fresh({ sendFails: true });
  await db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks')`);
  await db.exec(`insert into t values (1,'a')`);
  assert.equal((await db.query(`select count(*)::int c from t`)).rows[0].c, 1);
});

test("話題名の決まり: ns:英数字 以外は付けられない・関数直呼びでも ns: 以外は送らない", async () => {
  const db = await fresh();
  await assert.rejects(db.exec(`select public.ns_rt_attach('public.t', 'secret:tasks')`));
  await assert.rejects(db.exec(`select public.ns_rt_attach('public.t', 'ns:a b')`));
  await db.exec(`create trigger bad after insert on t for each statement execute function public.ns_rt_signal('other:topic')`);
  await db.exec(`insert into t values (1,'a')`);
  assert.equal(await count(db), 0);
});

test("付け直しても二重にならない（合図は1つ）", async () => {
  const db = await fresh();
  await db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks'); select public.ns_rt_attach('public.t', 'ns:tasks')`);
  await db.exec(`insert into t values (1,'a')`);
  assert.equal(await count(db), 1);
});

test("同じテーブルに別の話題も付けられる", async () => {
  const db = await fresh();
  await db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks'); select public.ns_rt_attach('public.t', 'ns:notifications')`);
  await db.exec(`insert into t values (1,'a')`);
  assert.equal(await count(db, "topic='ns:tasks'"), 1);
  assert.equal(await count(db, "topic='ns:notifications'"), 1);
});

test("受信ポリシー: ns: の話題だけ・broadcast だけ・authenticated だけ・書き込み不可", async () => {
  const db = await fresh();
  await db.exec(`insert into realtime.messages(topic, extension, event, payload, private) values
    ('ns:tasks','broadcast','changed','{}',true), ('ns:tasks','presence','changed','{}',true)`);
  const seen = async (role, topic) => {
    await db.exec(`set role ${role}`);
    await db.exec(`select set_config('realtime.topic', '${topic}', false)`);
    const n = (await db.query(`select count(*)::int c from realtime.messages`)).rows[0].c;
    await db.exec(`reset role`);
    return n;
  };
  assert.equal(await seen("authenticated", "ns:tasks"), 1);      // broadcast だけ（presence は除外）
  assert.equal(await seen("authenticated", "other:tasks"), 0);   // ns: 以外の話題は受信できない
  assert.equal(await seen("anon", "ns:tasks"), 0);               // 未ログインは受信できない
  await db.exec(`set role authenticated`);
  await assert.rejects(db.exec(`insert into realtime.messages(topic, extension) values ('ns:tasks','broadcast')`)); // 画面から送れない
  await db.exec(`reset role`);
  const pol = (await db.query(`select cmd from pg_policies where schemaname='realtime' and tablename='messages'`)).rows;
  assert.deepEqual(pol, [{ cmd: "SELECT" }]);
});

test("関数の権限: anon / authenticated は実行できない", async () => {
  const db = await fresh();
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`);
    await assert.rejects(db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks')`));
    await assert.rejects(db.exec(`select public.ns_rt_signal()`));
    await db.exec(`reset role`);
  }
});

test("通常の保存は authenticated でも動く（トリガーは security definer）", async () => {
  const db = await fresh();
  await db.exec(`grant insert on public.t to authenticated; grant usage on schema public to authenticated`);
  await db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks')`);
  await db.exec(`set role authenticated`);
  await db.exec(`insert into t values (1,'a')`);
  await db.exec(`reset role`);
  assert.equal(await count(db), 1);
});

test("二重適用OK・ロールバックでポリシーと関数が消え、トリガーが残っていれば止まる", async () => {
  const db = await fresh();
  await db.exec(SQL); // 2回目
  await db.exec(`select public.ns_rt_attach('public.t', 'ns:tasks')`);
  await assert.rejects(db.exec(RB), /depend|trigger/i); // トリガーを先に外す約束
  const name = (await db.query(`select tgname from pg_trigger where tgrelid='public.t'::regclass and not tgisinternal`)).rows[0].tgname;
  await db.exec(`drop trigger ${name} on public.t`);
  await db.exec(RB);
  const left = (await db.query(`select
     (select count(*) from pg_policies where schemaname='realtime')::int p,
     (select count(*) from pg_proc where proname in ('ns_rt_signal','ns_rt_attach'))::int f`)).rows[0];
  assert.deepEqual(left, { p: 0, f: 0 });
});

test("段1: 6表にトリガーが付き、ROLLBACKで全部外れる（他のトリガーは残る）", async () => {
  const db = await fresh();
  const S1 = readFileSync(new URL("../supabase/2026-12-12_realtime_stage1_triggers.sql", import.meta.url), "utf8");
  const S1R = readFileSync(new URL("../supabase/2026-12-12_realtime_stage1_triggers_ROLLBACK.sql", import.meta.url), "utf8");
  for (const t of ["hq_tasks", "hq_task_steps", "hq_notifications", "cost_transfer_requests", "spot_labor_requests", "hr_change_requests"])
    await db.exec(`create table public.${t} (id int primary key)`);
  await db.exec(`create function public.keep() returns trigger language plpgsql as $$ begin return null; end $$;
    create trigger keep_me after insert on public.hq_tasks for each statement execute function public.keep()`);
  await db.exec(S1);
  await db.exec(`insert into hq_tasks values (1); insert into hq_task_steps values (1); insert into hq_notifications values (1);
                 insert into cost_transfer_requests values (1); insert into spot_labor_requests values (1); insert into hr_change_requests values (1)`);
  const by = (await db.query(`select topic, count(*)::int c from realtime.messages group by 1 order by 1`)).rows;
  assert.deepEqual(by, [{ topic: "ns:approvals", c: 3 }, { topic: "ns:notifications", c: 1 }, { topic: "ns:tasks", c: 2 }]);
  await db.exec(S1R);
  const left = (await db.query(`select tgname from pg_trigger where not tgisinternal order by 1`)).rows;
  assert.deepEqual(left, [{ tgname: "keep_me" }]);
});

test("段3: info スキーマを含む4表に付き、ROLLBACKで外れる（段1のトリガーは残る）", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`create schema info`);
  for (const t of ["public.expense_requests", "public.profile_change_requests", "info.credential_change_requests", "info.credential_new_requests", "public.hq_tasks"])
    await db.exec(`create table ${t} (id int primary key)`);
  await db.exec(`select public.ns_rt_attach('public.hq_tasks','ns:tasks')`);
  await db.exec(rd("2026-12-12_realtime_stage3_triggers.sql"));
  await db.exec(`insert into expense_requests values (1); insert into profile_change_requests values (1);
                 insert into info.credential_change_requests values (1); insert into info.credential_new_requests values (1)`);
  assert.equal(await count(db, "topic='ns:approvals'"), 4);
  await db.exec(rd("2026-12-12_realtime_stage3_triggers_ROLLBACK.sql"));
  const left = (await db.query(`select tgrelid::regclass::text t from pg_trigger where not tgisinternal order by 1`)).rows;
  assert.deepEqual(left, [{ t: "hq_tasks" }]);
});

test("段4: hq_task_activity に付き、ROLLBACKで外れる", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`create table public.hq_task_activity (id int primary key)`);
  await db.exec(rd("2026-12-12_realtime_stage4_hq_activity.sql"));
  await db.exec(`insert into hq_task_activity values (1)`);
  assert.equal(await count(db, "topic='ns:tasks'"), 1);
  await db.exec(rd("2026-12-12_realtime_stage4_hq_activity_ROLLBACK.sql"));
  assert.equal((await db.query(`select count(*)::int c from pg_trigger where not tgisinternal`)).rows[0].c, 0);
});

test("Presence ポリシー: 話題ごとの役職・presenceだけ・書き込みはpresenceのみ・anon不可・ROLLBACKで消える", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`grant insert on realtime.messages to authenticated; grant usage on all sequences in schema realtime to authenticated;
    create schema auth; create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('t.uid', true),'')::uuid $$;
    grant usage on schema auth to authenticated, anon; grant execute on function auth.uid() to authenticated, anon;
    create table public.users (id uuid primary key, is_active bool, is_master bool default false, role text);
    insert into public.users values ('00000000-0000-0000-0000-00000000000a', true, false, 'HQ'),
                                    ('00000000-0000-0000-0000-00000000000b', true, false, 'SHAIN'),
                                    ('00000000-0000-0000-0000-00000000000c', false, false, 'HQ');
    create function public._is_request_admin() returns boolean language sql stable security definer set search_path = public
      as $$ select exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO','HQ'))) $$;
    grant select on public.users to authenticated;`);
  await db.exec(rd("2026-12-13_realtime_presence_policies.sql"));
  await db.exec(rd("2026-12-13_realtime_presence_policies.sql")); // 二重適用OK
  const as = async (role, uid, topic, sql) => { await db.exec(`set role ${role}`); await db.exec(`select set_config('realtime.topic','${topic}',false), set_config('t.uid','${uid}',false)`);
    try { return await db.query(sql); } finally { await db.exec(`reset role`); } };
  const HQ = "00000000-0000-0000-0000-00000000000a", STAFF = "00000000-0000-0000-0000-00000000000b", GONE = "00000000-0000-0000-0000-00000000000c";
  const ins = (t, ext = "presence") => `insert into realtime.messages(topic, extension) values ('${t}','${ext}')`;
  // 請求書: 本部・社長だけ
  await as("authenticated", HQ, "ns:presence:invoices", ins("ns:presence:invoices"));
  await assert.rejects(as("authenticated", STAFF, "ns:presence:invoices", ins("ns:presence:invoices")));
  await assert.rejects(as("authenticated", GONE, "ns:presence:invoices", ins("ns:presence:invoices")));   // 無効なアカウント
  // タスク: 有効な利用者
  await as("authenticated", STAFF, "ns:presence:tasks", ins("ns:presence:tasks"));
  await assert.rejects(as("authenticated", GONE, "ns:presence:tasks", ins("ns:presence:tasks")));
  // 未定義の話題・broadcast・anon は書けない
  await assert.rejects(as("authenticated", HQ, "ns:presence:other", ins("ns:presence:other")));
  await assert.rejects(as("authenticated", HQ, "ns:presence:invoices", ins("ns:presence:invoices", "broadcast")));
  await assert.rejects(as("anon", HQ, "ns:presence:tasks", ins("ns:presence:tasks")));
  // 読む: 同じ判定
  await db.exec(`insert into realtime.messages(topic, extension) values ('x','presence')`);
  const seen = async (role, uid, topic) => (await as(role, uid, topic, `select count(*)::int c from realtime.messages where extension='presence'`)).rows[0].c;
  assert.ok(await seen("authenticated", HQ, "ns:presence:invoices") >= 1);
  assert.equal(await seen("authenticated", STAFF, "ns:presence:invoices"), 0);
  assert.ok(await seen("authenticated", STAFF, "ns:presence:tasks") >= 1);
  assert.equal(await seen("anon", HQ, "ns:presence:tasks"), 0);
  await db.exec(rd("2026-12-13_realtime_presence_policies_ROLLBACK.sql"));
  const pol = (await db.query(`select policyname from pg_policies where schemaname='realtime' order by 1`)).rows.map(r=>r.policyname);
  assert.equal(JSON.stringify(pol), JSON.stringify(["ns_rt_receive_signals"]));
});

test("段5: 画面用の合図トリガー(無いテーブルは飛ばす)・再適用OK・ROLLBACKは段5の話題だけ外す", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`create table public.stores(id int); create table public.ck_tasks(id int); create table public.bank_import_files(id int);
    create table public.store_add_logs(id int); create table public.hq_tasks(id int);
    select public.ns_rt_attach('public.hq_tasks','ns:tasks');`);
  await db.exec(rd("2026-12-13_realtime_stage5_screens.sql"));
  await db.exec(rd("2026-12-13_realtime_stage5_screens.sql"));   // 二重適用OK（corporations 等が無くてもエラーにならない）
  const cnt = async () => (await db.query(`select c.relname, count(*)::int n from pg_trigger t join pg_class c on c.oid=t.tgrelid where not t.tgisinternal and t.tgname like 'ns\\_rt\\_%' group by 1 order by 1`)).rows.map(r=>r.relname+":"+r.n).join(",");
  assert.equal(await cnt(), "bank_import_files:1,ck_tasks:1,hq_tasks:1,store_add_logs:1,stores:1");
  await db.exec(rd("2026-12-13_realtime_stage5_screens_ROLLBACK.sql"));
  assert.equal(await cnt(), "hq_tasks:1");                        // 段1のトリガーは残る
});

test("段6: export/ar_receivables の合図トリガー・再適用OK・ROLLBACK", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`create table public.export_history(id int); create table public.ar_receivables(id int);`);   // tpl_media_alias は無い環境
  await db.exec(rd("2026-12-13_realtime_stage6_export_ar.sql"));
  await db.exec(rd("2026-12-13_realtime_stage6_export_ar.sql"));
  const n = async () => (await db.query(`select count(*)::int c from pg_trigger where not tgisinternal and tgname like 'ns\\_rt\\_%'`)).rows[0].c;
  assert.equal(await n(), 2);
  await db.exec(rd("2026-12-13_realtime_stage6_export_ar_ROLLBACK.sql"));
  assert.equal(await n(), 0);
});

test("info系: ns:info の合図トリガー（秘匿表は付けない）・既存の別話題トリガーは残る・ROLLBACKで ns:info だけ外れる", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`create schema info; create table info.credentials(id int); create table info.credential_secrets(id int); create table info.employee_salaries(id int);
    create table info.credential_change_requests(id int); select public.ns_rt_attach('info.credential_change_requests','ns:approvals');`);
  await db.exec(rd("2026-12-13_realtime_info_system.sql"));
  await db.exec(rd("2026-12-13_realtime_info_system.sql"));
  const rows = async () => (await db.query(`select c.relname, count(*)::int n from pg_trigger t join pg_class c on c.oid=t.tgrelid where not t.tgisinternal and t.tgname like 'ns\\_rt\\_%' group by 1 order by 1`)).rows.map(r=>r.relname+":"+r.n).join(",");
  assert.equal(await rows(), "credential_change_requests:2,credentials:1");   // secrets / salaries には付かない
  await db.exec(rd("2026-12-13_realtime_info_system_ROLLBACK.sql"));
  assert.equal(await rows(), "credential_change_requests:1");
});

test("日報: chat/cash の合図トリガー・再適用OK・ROLLBACKはこの2話題だけ外す", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`create table public.messages(id int); create table public.sf_cash_handoff_signatures(id int); create table public.hq_tasks(id int);
    select public.ns_rt_attach('public.hq_tasks','ns:tasks');`);
  await db.exec(rd("2026-12-13_realtime_nippo_chat_cash.sql")); await db.exec(rd("2026-12-13_realtime_nippo_chat_cash.sql"));
  const rows = async () => (await db.query(`select c.relname, count(*)::int n from pg_trigger t join pg_class c on c.oid=t.tgrelid where not t.tgisinternal and t.tgname like 'ns\\_rt\\_%' group by 1 order by 1`)).rows.map(r=>r.relname+":"+r.n).join(",");
  assert.equal(await rows(), "hq_tasks:1,messages:1,sf_cash_handoff_signatures:1");
  await db.exec(rd("2026-12-13_realtime_nippo_chat_cash_ROLLBACK.sql"));
  assert.equal(await rows(), "hq_tasks:1");
});

test("ns_rt_poke: 役職・話題の一覧・2秒の出しすぎ止め・anon不可・合図の失敗は呼んだ側を止めない・ROLLBACKで消える", async () => {
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  const setup = async (db) => {
    await db.exec(`create schema auth; create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('t.uid', true),'')::uuid $$;
      grant usage on schema auth to authenticated, anon; grant execute on function auth.uid() to authenticated, anon;
      create table public.users (id uuid primary key, is_active bool, is_master bool default false, role text);
      insert into public.users values ('00000000-0000-0000-0000-00000000000a', true, false, 'HQ'), ('00000000-0000-0000-0000-00000000000b', true, false, 'SHAIN');
      create function public._is_request_admin() returns boolean language sql stable security definer set search_path = public
        as $$ select exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO','HQ'))) $$;
      grant select on public.users to authenticated;`);
    await db.exec(rd("2026-12-13_realtime_poke.sql")); await db.exec(rd("2026-12-13_realtime_poke.sql"));   // 二重適用OK
  };
  const db = await fresh(); await setup(db);
  const HQ = "00000000-0000-0000-0000-00000000000a", STAFF = "00000000-0000-0000-0000-00000000000b";
  const call = async (role, uid, topic) => { await db.exec(`set role ${role}`); await db.exec(`select set_config('t.uid','${uid}',false)`);
    try { return (await db.query(`select public.ns_rt_poke('${topic}') r`)).rows[0].r; } finally { await db.exec(`reset role`); } };
  assert.equal(await call("authenticated", HQ, "ns:pl"), true);
  assert.equal(await count(db, "topic='ns:pl'"), 1);
  assert.equal((await db.query(`select payload::text p from realtime.messages where topic='ns:pl'`)).rows[0].p, "{}");
  assert.equal(await call("authenticated", HQ, "ns:pl"), false);                 // 2秒以内 → 出さない
  assert.equal(await count(db, "topic='ns:pl'"), 1);
  assert.equal(await call("authenticated", HQ, "ns:target"), true);              // 別の話題は出る
  await db.exec(`update public.ns_rt_poke_log set last_at = clock_timestamp() - interval '3 seconds' where topic='ns:pl'`);
  assert.equal(await call("authenticated", HQ, "ns:pl"), true);                  // 2秒たてば出る
  await assert.rejects(call("authenticated", STAFF, "ns:pl"));                   // 役職なし
  await assert.rejects(call("authenticated", HQ, "ns:presence:invoices"));       // presence 話題は不可
  await assert.rejects(call("authenticated", HQ, "ns:tasks"));                   // 一覧に無い話題は不可
  await assert.rejects(call("anon", HQ, "ns:pl"));                               // anon は実行不可
  await assert.rejects(call("authenticated", "", "ns:pl"));                      // 未ログイン
  // 実行権限: authenticated だけ（aclexplode）
  const acl = (await db.query(`select (aclexplode(p.proacl)).grantee::regrole::text g from pg_proc p where p.proname='ns_rt_poke'`)).rows.map(r=>r.g);
  assert.ok(acl.includes("authenticated")); assert.ok(!acl.includes("anon")); assert.ok(!acl.includes("-"));
  // 記録の表は直接さわれない
  await db.exec(`set role authenticated`); await assert.rejects(db.query(`select * from public.ns_rt_poke_log`)); await db.exec(`reset role`);
  // 合図の失敗は呼んだ側を止めない
  const db2 = await fresh({ sendFails: true }); await setup(db2);
  await db2.exec(`set role authenticated; select set_config('t.uid','${HQ}',false)`);
  assert.equal((await db2.query(`select public.ns_rt_poke('ns:pl') r`)).rows[0].r, false);
  await db2.exec(`reset role`);
  await db.exec(rd("2026-12-13_realtime_poke_ROLLBACK.sql"));
  assert.equal((await db.query(`select count(*)::int c from pg_proc where proname='ns_rt_poke'`)).rows[0].c, 0);
  assert.equal((await db.query(`select to_regclass('public.ns_rt_poke_log') is null r`)).rows[0].r, true);
});

test("受信を社内役職だけに絞る: 社内の有効な人は受け取れる・社外/役職なし/無効/未ログインは受け取れない・presence tasks も同条件・ROLLBACKで元に戻る", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`grant insert on realtime.messages to authenticated; grant usage on all sequences in schema realtime to authenticated;
    create schema auth; create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('t.uid', true),'')::uuid $$;
    grant usage on schema auth to authenticated, anon; grant execute on function auth.uid() to authenticated, anon;
    create table public.users (id uuid primary key, is_active bool, is_master bool default false, role text);
    insert into public.users values
      ('00000000-0000-0000-0000-00000000000a', true,  false, 'HQ'),
      ('00000000-0000-0000-0000-00000000000b', true,  false, 'AL'),
      ('00000000-0000-0000-0000-00000000000c', false, false, 'HQ'),        -- 無効
      ('00000000-0000-0000-0000-00000000000d', true,  false, 'PARTNER'),   -- 社外（将来の委託先）
      ('00000000-0000-0000-0000-00000000000e', true,  false, null),        -- 役職なし
      ('00000000-0000-0000-0000-00000000000f', true,  true,  'X');         -- マスター
    create function public._is_request_admin() returns boolean language sql stable security definer set search_path = public
      as $$ select exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO','HQ'))) $$;
    grant select on public.users to authenticated;`);
  await db.exec(rd("2026-12-13_realtime_presence_policies.sql"));
  await db.exec(`insert into realtime.messages(topic, extension, event, payload, private) values ('ns:pl','broadcast','changed','{}',true)`);
  const as = async (role, uid, topic, sql) => { await db.exec(`set role ${role}`); await db.exec(`select set_config('realtime.topic','${topic}',false), set_config('t.uid','${uid}',false)`);
    try { return await db.query(sql); } finally { await db.exec(`reset role`); } };
  const U = { HQ: "00000000-0000-0000-0000-00000000000a", AL: "00000000-0000-0000-0000-00000000000b", GONE: "00000000-0000-0000-0000-00000000000c",
              PARTNER: "00000000-0000-0000-0000-00000000000d", NOROLE: "00000000-0000-0000-0000-00000000000e", MASTER: "00000000-0000-0000-0000-00000000000f" };
  const seen = async (role, uid, topic = "ns:pl") => (await as(role, uid, topic, `select count(*)::int c from realtime.messages where extension='broadcast'`)).rows[0].c;
  // 適用前: ログイン済みなら誰でも受け取れた
  assert.equal(await seen("authenticated", U.PARTNER), 1);
  await db.exec(rd("2026-12-13_realtime_receive_internal_only.sql"));
  await db.exec(rd("2026-12-13_realtime_receive_internal_only.sql")); // 二重適用OK
  assert.equal(await seen("authenticated", U.HQ), 1);
  assert.equal(await seen("authenticated", U.AL), 1);
  assert.equal(await seen("authenticated", U.MASTER), 1);
  assert.equal(await seen("authenticated", U.PARTNER), 0);   // 社外
  assert.equal(await seen("authenticated", U.NOROLE), 0);    // 役職なし
  assert.equal(await seen("authenticated", U.GONE), 0);      // 無効
  assert.equal(await seen("authenticated", ""), 0);          // 未ログイン（uid なし）
  assert.equal(await seen("anon", U.HQ), 0);                 // anon
  assert.equal(await seen("authenticated", U.HQ, "other:pl"), 0); // ns: 以外は従来どおり不可
  // presence tasks も社内役職だけ
  const ins = `insert into realtime.messages(topic, extension) values ('ns:presence:tasks','presence')`;
  await as("authenticated", U.AL, "ns:presence:tasks", ins);
  await assert.rejects(as("authenticated", U.PARTNER, "ns:presence:tasks", ins));
  await assert.rejects(as("authenticated", U.GONE, "ns:presence:tasks", ins));
  await as("authenticated", U.HQ, "ns:presence:invoices", `insert into realtime.messages(topic, extension) values ('ns:presence:invoices','presence')`); // invoices は従来どおり
  await assert.rejects(as("authenticated", U.AL, "ns:presence:invoices", `insert into realtime.messages(topic, extension) values ('ns:presence:invoices','presence')`));
  // ポリシー本数は変わらない（3本）
  const pol = (await db.query(`select policyname from pg_policies where schemaname='realtime' order by 1`)).rows.map(r=>r.policyname);
  assert.equal(JSON.stringify(pol), JSON.stringify(["ns_rt_presence_read","ns_rt_presence_write","ns_rt_receive_signals"]));
  // 関数の権限: anon は実行不可・authenticated は可
  const acl = (await db.query(`select (aclexplode(p.proacl)).grantee::regrole::text g from pg_proc p where p.proname='ns_rt_receive_allowed'`)).rows.map(r=>r.g);
  assert.ok(acl.includes("authenticated")); assert.ok(!acl.includes("anon")); assert.ok(!acl.includes("-"));
  // ROLLBACK: 元に戻る（社外も受け取れる状態＝従来）・関数が消える・presence tasks は有効な利用者なら入れる
  await db.exec(rd("2026-12-13_realtime_receive_internal_only_ROLLBACK.sql"));
  assert.equal(await seen("authenticated", U.PARTNER), 1);
  assert.equal(await seen("authenticated", U.GONE), 1);
  assert.equal((await db.query(`select count(*)::int c from pg_proc where proname='ns_rt_receive_allowed'`)).rows[0].c, 0);
  await as("authenticated", U.PARTNER, "ns:presence:tasks", ins);
  await assert.rejects(as("authenticated", U.GONE, "ns:presence:tasks", ins));
});

test("入金管理の合図は社員以上だけ: AL・社外・無効は不可／他の話題はALも可／presence tasks は変わらない／ROLLBACKで元に戻る", async () => {
  const db = await fresh();
  const rd = (f) => readFileSync(new URL(`../supabase/${f}`, import.meta.url), "utf8");
  await db.exec(`grant insert on realtime.messages to authenticated; grant usage on all sequences in schema realtime to authenticated;
    create schema auth; create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('t.uid', true),'')::uuid $$;
    grant usage on schema auth to authenticated, anon; grant execute on function auth.uid() to authenticated, anon;
    create table public.users (id uuid primary key, is_active bool, is_master bool default false, role text);
    insert into public.users values
      ('00000000-0000-0000-0000-000000000001', true,  false, 'CEO'),
      ('00000000-0000-0000-0000-000000000002', true,  false, 'HQ'),
      ('00000000-0000-0000-0000-000000000003', true,  false, 'TEAM'),
      ('00000000-0000-0000-0000-000000000004', true,  false, 'TENCHO'),
      ('00000000-0000-0000-0000-000000000005', true,  false, 'SHAIN'),
      ('00000000-0000-0000-0000-000000000006', true,  false, 'AL'),
      ('00000000-0000-0000-0000-000000000007', true,  true,  'AL'),         -- マスター
      ('00000000-0000-0000-0000-000000000008', false, false, 'HQ'),         -- 無効
      ('00000000-0000-0000-0000-000000000009', true,  false, 'PARTNER');    -- 社外
    create function public._is_request_admin() returns boolean language sql stable security definer set search_path = public
      as $$ select exists (select 1 from public.users u where u.id = auth.uid() and u.is_active and (u.is_master or u.role in ('CEO','HQ'))) $$;
    grant select on public.users to authenticated;`);
  await db.exec(rd("2026-12-13_realtime_presence_policies.sql"));
  await db.exec(rd("2026-12-13_realtime_receive_internal_only.sql"));
  await db.exec(`insert into realtime.messages(topic, extension, event, payload, private) values
    ('ns:deposit','broadcast','changed','{}',true), ('ns:deposit_note','broadcast','changed','{}',true), ('ns:pl','broadcast','changed','{}',true)`);
  const as = async (role, uid, topic, sql) => { await db.exec(`set role ${role}`); await db.exec(`select set_config('realtime.topic','${topic}',false), set_config('t.uid','${uid}',false)`);
    try { return await db.query(sql); } finally { await db.exec(`reset role`); } };
  const id = (n) => `00000000-0000-0000-0000-00000000000${n}`;
  const seen = async (uid, topic) => (await as("authenticated", uid, topic, `select count(*)::int c from realtime.messages where extension='broadcast' and topic='${topic}'`)).rows[0].c;
  // internal_only 適用直後: ALも入金の合図を受け取れる
  assert.equal(await seen(id(6), "ns:deposit"), 1);
  await db.exec(rd("2026-12-13_realtime_receive_deposit_staff_only.sql"));
  await db.exec(rd("2026-12-13_realtime_receive_deposit_staff_only.sql")); // 二重適用OK
  for (const n of [1,2,3,4,5,7]) {   // CEO/HQ/TEAM/TENCHO/SHAIN/マスター
    assert.equal(await seen(id(n), "ns:deposit"), 1, `deposit role ${n}`);
    assert.equal(await seen(id(n), "ns:deposit_note"), 1);
  }
  for (const n of [6,8,9]) {         // AL / 無効 / 社外
    assert.equal(await seen(id(n), "ns:deposit"), 0, `deposit blocked ${n}`);
    assert.equal(await seen(id(n), "ns:deposit_note"), 0);
  }
  assert.equal(await seen("", "ns:deposit"), 0);                  // 未ログイン
  assert.equal(await seen(id(6), "ns:pl"), 1);                    // 他の話題はALも従来通り
  assert.equal(await seen(id(9), "ns:pl"), 0);                    // 社外は他の話題も不可（前回の絞りのまま）
  await as("authenticated", id(6), "ns:presence:tasks", `insert into realtime.messages(topic, extension) values ('ns:presence:tasks','presence')`); // presence tasks はALも可のまま
  await db.exec(rd("2026-12-13_realtime_receive_deposit_staff_only_ROLLBACK.sql"));
  assert.equal(await seen(id(6), "ns:deposit"), 1);               // 元に戻る
  assert.equal(await seen(id(9), "ns:deposit"), 0);               // 社外はそのまま不可
});
