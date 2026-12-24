// deno test --allow-env supabase/functions/ig-api/ig_test.ts （通信もDBも偽物）
// deno-lint-ignore-file no-explicit-any
import { callerOf, encryptGbp, GbpError } from "../_shared/gbp.ts";
import { parseSignedRequest } from "../_shared/instagram.ts";
import { callback } from "../ig-oauth-callback/core.ts";
import { handle, needsRefresh, okPhoto, tick, TIMING } from "./core.ts";

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
const rejects = async (f: () => Promise<unknown>, status: number) => {
  try { await f(); } catch (e) { if (e instanceof GbpError && e.status === status) return; throw e; }
  throw new Error("断られるはずが通った");
};
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ADMIN, TENCHO, S1, S2, B1, B2, POST] = [1, 2, 3, 4, 5, 6, 7].map(U);

Deno.env.set("SUPABASE_URL", "https://example.supabase.co");
Deno.env.set("GBP_TOKEN_KEY", btoa("0".repeat(32)));
Deno.env.set("IG_APP_ID", "1");
Deno.env.set("IG_APP_SECRET", "test-secret");
TIMING.pollMs = 1; TIMING.maxMs = 20;
const PHOTO = `https://example.supabase.co/storage/v1/object/public/gbp-media/2027-01/${U(9)}.jpg`;

// ---- 偽物のDB（使う操作だけ）----
function fakeDb(tables: Record<string, any[]>) {
  const from = (name: string) => {
    const rows = tables[name] ??= [];
    const filters: ((r: any) => boolean)[] = [];
    let op = "select", val: any, one = false;
    const run = () => {
      let hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "insert") { hit = [val].flat().map((v) => ({ id: crypto.randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...v })); rows.push(...hit); }
      if (op === "update") hit.forEach((r) => Object.assign(r, val));
      if (op === "delete") hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
      const data = hit.map((r) => ({ ...r }));
      return { data: one ? data[0] ?? null : data, error: null };
    };
    const q: any = {
      select: () => q, order: () => q, limit: () => q,
      insert: (v: any) => (op = "insert", val = v, q), update: (v: any) => (op = "update", val = v, q), delete: () => (op = "delete", q),
      eq: (k: string, v: any) => (filters.push((r) => r[k] === v), q), in: (k: string, v: any[]) => (filters.push((r) => v.includes(r[k])), q),
      is: (k: string, v: any) => (filters.push((r) => (r[k] ?? null) === v), q), lt: (k: string, v: string) => (filters.push((r) => r[k] < v), q),
      lte: (k: string, v: string) => (filters.push((r) => r[k] <= v), q), gt: (k: string, v: string) => (filters.push((r) => r[k] > v), q),
      or: () => q, maybeSingle: () => (one = true, q), single: () => (one = true, q),
      then: (ok: any, ng: any) => Promise.resolve().then(run).then(ok, ng),
    };
    return q;
  };
  return { from } as any;
}
async function world() {
  const t: Record<string, any[]> = {
    users: [{ id: ADMIN, role: "CEO", is_active: true, is_master: true }, { id: TENCHO, role: "TENCHO", is_active: true, is_master: false }],
    stores: [{ id: S1, name: "一", is_active: true }, { id: S2, name: "二", is_active: true }],
    user_stores: [{ user_id: TENCHO, store_id: S1 }],
    shukyaku_brands: [{ id: B1, store_id: S1, name: "看板1" }, { id: B2, store_id: S2, name: "看板2" }],
    ig_accounts: [{ id: U(8), brand_id: B1, ig_user_id: "111", status: "active", token_cipher: await encryptGbp("tok"), token_expires_at: new Date(Date.now() + 50 * 864e5).toISOString(), stats_at: new Date().toISOString() }],
    ig_posts: [{ id: POST, brand_id: B1, body: "本文", photo_url: PHOTO, status: "draft", publish_sent_at: null }],
  };
  const sb = fakeDb(t);
  return { t, sb, admin: await callerOf(sb, ADMIN), tencho: await callerOf(sb, TENCHO) };
}
// ---- 偽物のInstagram ----
function fakeIg(o: { status?: () => string; publish?: () => Response } = {}) {
  const real = globalThis.fetch, calls: string[] = [];
  globalThis.fetch = ((input: any, init?: any) => {
    const path = new URL(String(input)).pathname, method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const ok = (b: unknown) => Promise.resolve(new Response(JSON.stringify(b)));
    if (path.endsWith("/media_publish")) return o.publish ? Promise.resolve().then(o.publish) : ok({ id: "m1" });
    if (path.endsWith("/media")) return ok({ id: "c1" });
    if (path.endsWith("/c1")) return ok({ status_code: o.status?.() ?? "FINISHED" });
    if (path.endsWith("/m1")) return ok({ permalink: "https://www.instagram.com/p/x/" });
    return ok({});
  }) as typeof fetch;
  return { published: () => calls.filter((c) => c.endsWith("/media_publish")).length, made: () => calls.filter((c) => c.endsWith("/media")).length, restore: () => { globalThis.fetch = real; } };
}

Deno.test("権限: 他店は403、店長はつなぐ・解除が403", async () => {
  const { sb, tencho } = await world();
  await rejects(() => handle(sb, tencho, { action: "ig_save", mode: "draft", brandIds: [B2], body: "a", photoUrl: PHOTO }), 403);
  await rejects(() => handle(sb, tencho, { action: "ig_connect_start", brandId: B1 }), 403);
  await rejects(() => handle(sb, tencho, { action: "ig_disconnect", brandId: B1 }), 403);
  const s = await handle(sb, tencho, { action: "ig_status" });
  eq([s.brands.length, JSON.stringify(s).includes("token_cipher")], [1, false]);
});
Deno.test("同時に2回押しても、media_publish は1回", async () => {
  const { sb, t, tencho } = await world(), ig = fakeIg();
  try {
    const r = await Promise.allSettled([1, 2].map(() => handle(sb, tencho, { action: "ig_publish", id: POST })));
    eq(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    eq([ig.published(), t.ig_posts[0].status, t.ig_posts[0].permalink], [1, "published", "https://www.instagram.com/p/x/"]);
  } finally { ig.restore(); }
});
Deno.test("公開の結果が分からない: 送り直さず「失敗」。実は出ていたら公開済み", async () => {
  for (const [after, want] of [["FINISHED", "failed"], ["PUBLISHED", "published"]]) {
    const { sb, t, tencho } = await world();
    let sent = false;
    const ig = fakeIg({ status: () => sent ? after : "FINISHED", publish: () => { sent = true; throw new TypeError("切れた https://x?access_token=tok"); } });
    try {
      await handle(sb, tencho, { action: "ig_publish", id: POST }).catch((e) => { if (e.message.includes("tok")) throw new Error("トークンが漏れた"); });
      eq([ig.published(), t.ig_posts[0].status], [1, want]);
      if (want === "failed") eq(t.ig_posts[0].error.includes("Instagramを見て"), true);
    } finally { ig.restore(); }
  }
});
Deno.test("準備が間に合わなければ送信中のまま。tickが同じ入れ物で続きをする", async () => {
  const { sb, t, tencho } = await world();
  let s = "IN_PROGRESS";
  const ig = fakeIg({ status: () => s });
  try {
    eq((await handle(sb, tencho, { action: "ig_publish", id: POST })).pending, true);
    eq([t.ig_posts[0].status, t.ig_posts[0].container_id, ig.published()], ["sending", "c1", 0]);
    s = "FINISHED";
    t.ig_posts[0].updated_at = new Date(Date.now() - 11 * 60e3).toISOString();
    await tick(sb);
    eq([t.ig_posts[0].status, ig.published(), ig.made()], ["published", 1, 1]);
  } finally { ig.restore(); }
});
Deno.test("命令を送った後に止まった投稿は、tickが送り直さない", async () => {
  const { sb, t } = await world(), ig = fakeIg();
  try {
    Object.assign(t.ig_posts[0], { status: "sending", container_id: "c1", publish_sent_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z" });
    await tick(sb);
    eq([t.ig_posts[0].status, ig.published()], ["failed", 0]);
  } finally { ig.restore(); }
});
Deno.test("写真URLは自分のところのgbp-mediaだけ", async () => {
  const { sb, tencho } = await world();
  eq(okPhoto(PHOTO), true);
  for (const u of ["https://evil.example.com/a.jpg", PHOTO.replace("gbp-media", "other"), PHOTO + "?x=1", PHOTO.replace(".jpg", ".png"), PHOTO.replace("2027-01", "../x")]) {
    eq(okPhoto(u), false);
    await rejects(() => handle(sb, tencho, { action: "ig_save", mode: "draft", brandIds: [B1], body: "a", photoUrl: u }), 400);
  }
});
Deno.test("signed_request の署名を確かめ、合わなければ400", async () => {
  const enc = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sign = async (secret: string) => {
    const p = enc(new TextEncoder().encode('{"algorithm":"HMAC-SHA256","user_id":"111"}'));
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return enc(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(p)))) + "." + p;
  };
  eq(await parseSignedRequest(await sign("test-secret"), "test-secret"), { userId: "111" });
  eq(await parseSignedRequest(await sign("wrong"), "test-secret"), null);
  const { sb, t } = await world();
  const post = async (signed: string) => await callback(sb, new Request("https://x/f?delete=1", { method: "POST", body: new URLSearchParams({ signed_request: signed }) }));
  eq((await post(await sign("wrong"))).status, 400);
  eq(t.ig_accounts[0].status, "active");
  const r = await post(await sign("test-secret"));
  eq([r.status, !!(await r.json()).confirmation_code, t.ig_accounts[0].status, t.ig_accounts[0].token_cipher], [200, true, "disconnected", null]);
});
Deno.test("トークン更新: 24時間以上たっていて、期限前10日以内だけ", () => {
  const now = Date.now(), at = (days: number) => new Date(now + days * 864e5).toISOString();
  const a = (exp: number, last: number, status = "active") => needsRefresh({ status, token_expires_at: at(exp), token_refreshed_at: at(last) }, now);
  eq([a(9, -2), a(11, -2), a(9, -0.5), a(-1, -61), a(9, -2, "invalid")], [true, false, false, false, false]);
});
