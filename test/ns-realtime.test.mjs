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
    Date: class { constructor(v) { this._t = v ?? t; } toISOString() { return new globalThis.Date(this._t).toISOString(); } static now() { return t; } },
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

test("off() で解除（合図を受けない）・受け手がいなくなったら接続も閉じてハートビートも止まる", () => {
  const w = world(); let n = 0;
  const off = w.root.NsRealtime.on("ns:tasks", () => n++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  off();
  ws.recv({ topic: "realtime:ns:tasks", event: "broadcast", payload: {} });
  w.advance(5000); assert.equal(n, 0);
  w.advance(26_000); assert.equal(ws.sent.some((m) => m.topic === "phoenix" && m.event === "heartbeat"), false);
});

// ---- Presence（対応中・入力中）----
const pjoin = (w, ws, topic) => join(w, ws, topic);
test("presence: 参加で presence の設定（key・enabled）・参加後に自分の状態を track・相手の一覧に自分は含まれない", () => {
  const w = world(); const seen = [];
  const p = w.root.NsRealtime.presence("ns:presence:invoices", { onChange: (o) => seen.push(o) });
  p.set({ item: "i1", mode: "working", name: "A" });
  const ws = w.sockets[0]; ws.open();
  const j = ws.sent.find((m) => m.event === "phx_join");
  assert.equal(j.payload.config.private, true);
  assert.equal(j.payload.config.presence.enabled, true);
  const myKey = j.payload.config.presence.key; assert.ok(myKey.startsWith("u-"));
  pjoin(w, ws, "ns:presence:invoices");
  const tr = ws.sent.find((m) => m.event === "presence");
  assert.equal(tr.payload.event, "track"); assert.equal(tr.payload.payload.item, "i1"); assert.equal(tr.payload.payload.mode, "working"); assert.ok(tr.payload.payload.since);
  const topic = "realtime:ns:presence:invoices";
  ws.recv({ topic, event: "presence_state", payload: { [myKey]: { metas: [{ phx_ref: "r0", item: "i1", mode: "working", name: "A" }] }, other1: { metas: [{ phx_ref: "r1", item: "i1", mode: "working", name: "B" }] } } });
  assert.equal(JSON.stringify(p.others()), JSON.stringify([{ key: "other1", item: "i1", mode: "working", name: "B" }]));
  assert.equal(seen.length, 1);
});
test("presence: 参加・更新・退出の差分が一覧に反映される", () => {
  const w = world(); const p = w.root.NsRealtime.presence("ns:presence:tasks", {});
  const ws = w.sockets[0]; ws.open(); pjoin(w, ws, "ns:presence:tasks");
  const topic = "realtime:ns:presence:tasks";
  ws.recv({ topic, event: "presence_diff", payload: { joins: { k1: { metas: [{ phx_ref: "a", item: "t1", mode: "viewing", name: "B" }] } }, leaves: {} } });
  assert.equal(p.others().length, 1);
  ws.recv({ topic, event: "presence_diff", payload: { joins: { k1: { metas: [{ phx_ref: "b", item: "t1", mode: "typing", name: "B" }] } }, leaves: { k1: { metas: [{ phx_ref: "a" }] } } } });
  assert.equal(JSON.stringify(p.others()), JSON.stringify([{ key: "k1", item: "t1", mode: "typing", name: "B" }]));
  ws.recv({ topic, event: "presence_diff", payload: { joins: {}, leaves: { k1: { metas: [{ phx_ref: "b" }] } } } });
  assert.equal(p.others().length, 0);
});
test("presence: clear で untrack・切断で一覧が空になり、再接続で自分の状態を送り直す", () => {
  const w = world(); const seen = [];
  const p = w.root.NsRealtime.presence("ns:presence:tasks", { onChange: (o) => seen.push(o.length) });
  p.set({ item: "t1", mode: "typing", name: "A" });
  let ws = w.sockets[0]; ws.open(); pjoin(w, ws, "ns:presence:tasks");
  ws.recv({ topic: "realtime:ns:presence:tasks", event: "presence_diff", payload: { joins: { k1: { metas: [{ phx_ref: "a", item: "t1", name: "B" }] } }, leaves: {} } });
  p.clear();
  assert.ok(ws.sent.some((m) => m.event === "presence" && m.payload.event === "untrack"));
  p.set({ item: "t2", mode: "working", name: "A" });
  ws.drop();
  assert.equal(p.others().length, 0);                 // 切断中は相手の状態が分からない
  w.advance(1100); ws = w.sockets[1]; ws.open(); pjoin(w, ws, "ns:presence:tasks");
  const tr = ws.sent.filter((m) => m.event === "presence");
  assert.equal(tr.length, 1); assert.equal(tr[0].payload.payload.item, "t2");
});
test("presence: 話題名の決まり(ns:presence:英小文字数字_)以外は何もしない", () => {
  const w = world(); const p = w.root.NsRealtime.presence("ns:tasks", {});
  p.set({ a: 1 }); assert.equal(w.sockets.length, 0); assert.equal(p.others().length, 0);
});
test("presence: typing は2秒に1回まで・4秒止まると元の状態に戻る・since が自動で付く", () => {
  const w = world(); const p = w.root.NsRealtime.presence("ns:presence:tasks", {});
  const ws = w.sockets[0]; ws.open(); pjoin(w, ws, "ns:presence:tasks");
  const base = { item: "t1", mode: "viewing", name: "A" };
  p.set(base);
  const tracks = () => ws.sent.filter((m) => m.event === "presence" && m.payload.event === "track").map((m) => m.payload.payload);
  assert.equal(tracks().length, 1); assert.ok(tracks()[0].since);
  const since0 = tracks()[0].since;
  for (let i = 0; i < 10; i++) { p.typing(base); w.advance(100); }        // 1秒間キーを打ち続ける
  assert.equal(tracks().length, 2); assert.equal(tracks()[1].mode, "typing"); assert.equal(tracks()[1].since, since0);
  w.advance(1500); p.typing(base);                                        // 2秒たったので再送
  assert.equal(tracks().length, 3);
  w.advance(4100);                                                        // 打つのが止まって4秒 → 元に戻る
  const last = tracks()[tracks().length - 1]; assert.equal(last.mode, "viewing");
});

test("off: 最後の受け手が外れたら話題から抜け(phx_leave)・すべて外れたら接続を閉じて再接続しない", () => {
  const w = world();
  const off1 = w.root.NsRealtime.on("ns:chat", () => {});
  const off2 = w.root.NsRealtime.on("ns:cash", () => {});
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:chat"); join(w, ws, "ns:cash");
  off1();
  assert.ok(ws.sent.some((m) => m.event === "phx_leave" && m.topic === "realtime:ns:chat"));
  assert.equal(w.root.NsRealtime.status().topics.join(","), "ns:cash");
  off2();
  assert.ok(ws.sent.some((m) => m.event === "phx_leave" && m.topic === "realtime:ns:cash"));
  w.advance(120000);
  assert.equal(w.sockets.length, 1);                                           // 再接続しない
  assert.equal(w.root.NsRealtime.isLive(), false);
  // もう一度 on すれば張り直される
  w.root.NsRealtime.on("ns:chat", () => {}); w.advance(10);
  assert.equal(w.sockets.length, 2);
});
test("off: 同じ話題に別の受け手が残っていれば抜けない", () => {
  const w = world();
  const a = w.root.NsRealtime.on("ns:chat", () => {}); w.root.NsRealtime.on("ns:chat", () => {});
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:chat");
  a();
  assert.equal(ws.sent.some((m) => m.event === "phx_leave"), false);
});

test("sessionFn: 画面が渡したトークンを使う（localStorage が空でも接続する）", () => {
  const w = world({ session: false });
  const tok = "h." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64") + ".s";
  w.root.NS_RT_CONFIG = { sessionFn: () => ({ at: tok, uid: "u1" }) };
  w.root.NsRealtime.on("ns:chat", () => {});
  w.advance(10);
  assert.equal(w.sockets.length, 1);
});

test("タブが表に戻ったとき: 裏にいた時間が短ければ取り直さない・長ければ取り直す", () => {
  const w = world(); let n = 0;
  w.root.NsRealtime.on("ns:tasks", () => n++);
  const ws = w.sockets[0]; ws.open(); join(w, ws, "ns:tasks");
  w.setHidden(true); w.docL.visibilitychange(); w.advance(20_000);
  w.setHidden(false); w.docL.visibilitychange(); w.advance(3000);
  assert.equal(n, 0);                              // 20秒だけ裏 → 取り直さない
  w.setHidden(true); w.docL.visibilitychange(); w.advance(70_000);
  w.setHidden(false); w.docL.visibilitychange(); w.advance(3000);
  assert.equal(n, 1);                              // 70秒裏 → 取り直す
});

test("catchUp:false の受け手は、再接続・タブ復帰では取り直さず、本物の合図だけで取り直す", () => {
  const w = world(); let heavy = 0, light = 0;
  w.root.NsRealtime.on("ns:pl", () => heavy++, { catchUp: false });
  w.root.NsRealtime.on("ns:tasks", () => light++);
  let ws = w.sockets[0]; ws.open(); join(w, ws, "ns:pl"); join(w, ws, "ns:tasks");
  w.setHidden(true); w.docL.visibilitychange(); w.advance(70_000);
  w.setHidden(false); w.docL.visibilitychange(); w.advance(3000);
  assert.equal(heavy, 0); assert.equal(light, 1);  // 復帰: 軽い方だけ
  ws.drop(); w.advance(1100); ws = w.sockets[1]; ws.open(); join(w, ws, "ns:pl"); join(w, ws, "ns:tasks"); w.advance(3000);
  assert.equal(heavy, 0); assert.equal(light, 2);  // 再接続: 軽い方だけ
  ws.recv({ topic: "realtime:ns:pl", event: "broadcast", payload: {} }); w.advance(1000);
  assert.equal(heavy, 1);                          // 本物の合図は受ける
});
