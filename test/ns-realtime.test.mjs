// ns-realtime.js の動作試験（偽の WebSocket・偽の時計）。実行: node --test test/ns-realtime.test.mjs
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../ns-realtime.js", import.meta.url), "utf8");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (expMs) => `h.${b64({ exp: Math.floor(expMs / 1000) })}.s`;

function world({ session = true, hidden = false, noWS = false } = {}) {
  let t = 1_000_000_000_000;
  const timers = []; let tid = 0;
  const setTimeout_ = (fn, ms) => { const id = ++tid; timers.push({ id, at: t + ms, fn, every: 0 }); return id; };
  const setInterval_ = (fn, ms) => { const id = ++tid; timers.push({ id, at: t + ms, fn, every: ms }); return id; };
  const clear = (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); };
  const advance = (ms) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const n = timers[0];
      if (!n || n.at > end) break;
      t = n.at;
      if (n.every) n.at += n.every; else timers.splice(0, 1);
      n.fn();
    }
    t = end;
  };
  const store = new Map();
  if (session) store.set("nsportal_session_v1", JSON.stringify({ at: jwt(t + 3600_000), rt: "r", uid: "u" }));
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.closed = true; this.onclose && this.onclose(); }
    open() { this.onopen && this.onopen(); }
    recv(o) { this.onmessage && this.onmessage({ data: JSON.stringify(o) }); }
    drop() { this.onclose && this.onclose(); }
  }
  const listeners = {}; const docL = {};
  const root = {
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    document: { hidden, addEventListener: (e, f) => (docL[e] = f) },
    addEventListener: (e, f) => (listeners[e] = f),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    setTimeout: setTimeout_, clearTimeout: clear, setInterval: setInterval_, clearInterval: clear,
    Date: { now: () => t },
    JSON, Object, Math, String, Array,
  };
  if (!noWS) root.WebSocket = FakeWS;
  root.window = root; root.globalThis = root;
  const ctx = vm.createContext(root);
  vm.runInContext(SRC.replace(/\}\)\(typeof window[\s\S]*$/, "})(globalThis);"), ctx);
  return { root, ctx, sockets, advance, store, docL, listeners, setHidden: (h) => (root.document.hidden = h), now: () => t, jwt };
}
const join = (w, ws, topic) => {
  const j = ws.sent.find((m) => m.event === "phx_join" && m.topic === "realtime:" + topic);
  assert.ok(j, "join sent for " + topic);
  ws.recv({ topic: "realtime:" + topic, event: "phx_reply", ref: j.ref, payload: { status: "ok" } });
  return j;
};

test("未ログインなら接続しない・エラーも出さない", () => {
  const w = world({ session: false });
  w.root.NsRealtime.on("ns:tasks", () => {});
  assert.equal(w.sockets.length, 0);
  assert.equal(w.root.NsRealtime.isLive(), false);
});

test("WebSocket 非対応でも何も壊れない", () => {
  const w = world({ noWS: true });
  assert.doesNotThrow(() => w.root.NsRealtime.on("ns:tasks", () => {}));
  assert.equal(w.root.NsRealtime.isLive(), false);
});

test("接続: private チャンネル・トークン付きで参加・ns: 以外の話題は無視", () => {
  const w = world();
  w.root.NsRealtime.on("ns:tasks", () => {});
  assert.equal(w.root.NsRealtime.on("other:x", () => {}).name, "off" === "off" ? w.root.NsRealtime.on("other:x", () => {}).name : "");
  assert.equal(w.sockets.length, 1);
  assert.match(w.sockets[0].url, /^wss:\/\/uuvsxzhpxtghojoubjcc\.supabase\.co\/realtime\/v1\/websocket\?apikey=.+&vsn=1\.0\.0$/);
  w.sockets[0].open();
  const j = join(w, w.sockets[0], "ns:tasks");
  assert.equal(j.payload.config.private, true);
  assert.deepEqual(j.payload.config.postgres_changes, []);
  assert.ok(j.payload.access_token.startsWith("h."));
  assert.equal(w.sockets[0].sent.some((m) => m.topic === "realtime:other:x"), false);
  assert.equal(w.root.NsRealtime.isLive(), true);
});

test("合図1回で0.3秒後に1回だけ取り直す・連続の合図はまとめる", () => {
  const w = world(); let n = 0;
  w.root.NsRealtime.on("ns:tasks", () => n++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  for (let i = 0; i < 10; i++) ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: { event: "changed", payload: {}, type: "broadcast" } });
  w.advance(200); assert.equal(n, 0);
  w.advance(200); assert.equal(n, 1);
  w.advance(10_000); assert.equal(n, 1);
});

test("最短の間隔: 直後の合図は前回から1.5秒あけて1回", () => {
  const w = world(); let n = 0;
  w.root.NsRealtime.on("ns:tasks", () => n++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  const sig = () => ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  sig(); w.advance(400); assert.equal(n, 1);
  sig(); w.advance(500); assert.equal(n, 1);   // まだ1.5秒たっていない
  w.advance(1000); assert.equal(n, 2);
});

test("話題ごとに別々・画面ごとの間隔指定が効く", () => {
  const w = world(); let a = 0, b = 0;
  w.root.NsRealtime.on("ns:tasks", () => a++);
  w.root.NsRealtime.on("ns:approvals", () => b++, { debounceMs: 4000 });
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks"); join(w, ws, "ns:approvals");
  ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  ws.recv({ topic: "realtime:ns:approvals", event: "broadcast", payload: {} });
  w.advance(400); assert.deepEqual([a, b], [1, 0]);
  w.advance(4000); assert.deepEqual([a, b], [1, 1]);
});

test("入力中(defer)は後回し・終わったら取り直す", () => {
  const w = world(); let n = 0, typing = true;
  w.root.NsRealtime.on("ns:tasks", () => n++, { defer: () => typing });
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  w.advance(10_000); assert.equal(n, 0);
  typing = false; w.advance(2500); assert.equal(n, 1);
});

test("裏のタブでも合図で取り直す・表に戻ったときにもう1回", () => {
  const w = world({ hidden: true }); let n = 0;
  w.root.NsRealtime.on("ns:tasks", () => n++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  w.advance(1000); assert.equal(n, 1);            // 裏でも取り直し済み
  w.setHidden(false); w.docL.visibilitychange(); w.advance(2000);
  assert.equal(n, 2);                              // 表に戻ったときの安全の取り直し
});

test("切断→少し待って再接続→再接続時に1回取り直す（取りこぼし防止）", () => {
  const w = world(); let n = 0;
  w.root.NsRealtime.on("ns:tasks", () => n++);
  let ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  ws.drop();
  assert.equal(w.root.NsRealtime.isLive(), false);
  w.advance(1100); assert.equal(w.sockets.length, 2);
  ws = w.sockets[1]; ws.open(); join(w, ws, "ns:tasks");
  w.advance(2000); assert.equal(n, 1);
  assert.equal(w.root.NsRealtime.isLive(), true);
});

test("つながらない間は待ち時間をのばして再試行・成功で戻る", () => {
  const w = world();
  w.root.NsRealtime.on("ns:tasks", () => {});
  w.sockets[0].drop(); w.advance(1100);      // 1s
  w.sockets[1].drop(); w.advance(2100);      // 2s
  w.sockets[2].drop(); w.advance(3000); assert.equal(w.sockets.length, 3); // 次は5s
  w.advance(2100); assert.equal(w.sockets.length, 4);
});

test("参加を断られたら(権限なし等)ライブ扱いにならない＝今までの定期取得に任せる", () => {
  const w = world();
  w.root.NsRealtime.on("ns:tasks", () => {});
  const ws = w.sockets[0]; ws.open();
  const j = ws.sent.find((m) => m.event === "phx_join");
  ws.recv({ topic: "realtime:ns:tasks", event: "phx_reply", ref: j.ref, payload: { status: "error", response: { reason: "Unauthorized" } } });
  assert.equal(w.root.NsRealtime.isLive(), false);
});

test("トークン更新に追従: 新しいトークンを access_token で渡す（つなぎ直さない）", () => {
  const w = world();
  w.root.NsRealtime.on("ns:tasks", () => {});
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  const fresh = w.jwt(w.now() + 7200_000);
  w.store.set("nsportal_session_v1", JSON.stringify({ at: fresh, rt: "r2", uid: "u" }));
  w.listeners.storage({ key: "nsportal_session_v1" });
  const m = ws.sent.filter((x) => x.event === "access_token");
  assert.equal(m.length, 1); assert.equal(m[0].payload.access_token, fresh); assert.equal(m[0].topic, "realtime:ns:tasks");
  assert.equal(w.sockets.length, 1);
});

test("ログアウトしたら切断・再ログインでつなぐ", () => {
  const w = world();
  w.root.NsRealtime.on("ns:tasks", () => {});
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  w.store.delete("nsportal_session_v1"); w.listeners.storage({ key: "nsportal_session_v1" });
  assert.equal(ws.closed, true); assert.equal(w.root.NsRealtime.isLive(), false);
  w.advance(60_000); assert.equal(w.sockets.length, 1); // 未ログインの間はつながない
  w.store.set("nsportal_session_v1", JSON.stringify({ at: w.jwt(w.now() + 3600_000), rt: "r", uid: "u" }));
  w.listeners.storage({ key: "nsportal_session_v1" }); assert.equal(w.sockets.length, 2);
});

test("期限切れトークンでは接続しない（画面側の更新を待つ）", () => {
  const w = world({ session: false });
  w.store.set("nsportal_session_v1", JSON.stringify({ at: w.jwt(w.now() - 1000), rt: "r", uid: "u" }));
  w.root.NsRealtime.on("ns:tasks", () => {});
  assert.equal(w.sockets.length, 0);
  w.store.set("nsportal_session_v1", JSON.stringify({ at: w.jwt(w.now() + 3600_000), rt: "r", uid: "u" }));
  w.advance(31_000); assert.equal(w.sockets.length, 1); // 更新されたら自動でつなぐ
});

test("画面の取り直しが例外・Promise失敗でも部品は止まらない", () => {
  const w = world(); let ok = 0;
  w.root.NsRealtime.on("ns:tasks", () => { throw new Error("x"); });
  w.root.NsRealtime.on("ns:tasks", () => Promise.reject(new Error("y")));
  w.root.NsRealtime.on("ns:tasks", () => ok++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  w.advance(2000); assert.equal(ok, 1);
});

test("off() で解除・ハートビートを送る", () => {
  const w = world(); let n = 0;
  const off = w.root.NsRealtime.on("ns:tasks", () => n++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  off();
  ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  w.advance(5000); assert.equal(n, 0);
  w.advance(26_000); assert.ok(ws.sent.some((m) => m.topic === "phoenix" && m.event === "heartbeat"));
});
