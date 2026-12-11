/*
 * ns-realtime.js — 画面のリアルタイム更新の共通部品（管理ボード19番・担当F）
 *
 * 考え方: サーバーは「変わったよ」という中身のない合図だけを送る。
 *         受けた画面が、今までどおりの取り直し（RPC）で最新を読む。
 *         合図にはデータが何も載らない（誰に何が見えるかは今までどおり RPC が決める）。
 *
 * 使い方（1〜数行）:
 *   <script src="ns-realtime.js"></script>
 *   NsRealtime.on("ns:tasks", () => reloadTasks());                       // 基本
 *   NsRealtime.on("ns:tasks", reload, { defer: () => typingNow() });      // 入力中などは後回し
 *   話題は ns:invoices / ns:tasks / ns:approvals / ns:notifications。
 *
 * 約束:
 *   - この部品が読めない・つながらない・ブラウザが対応していないときも、画面は今までどおり動く
 *     （この部品は何も壊さない。今までの定期取得は画面側にそのまま残すこと）。
 *   - 未ログインのときは何もしない（接続しない）。
 *   - 合図はまとめる（同じ話題は debounceMs(0.3秒)待って1回・前回から minGapMs(1.5秒)あける）。
 *   - 裏のタブも合図で取り直す（切り替えたときに最新）。再接続したとき・タブが表に戻ったときは、取りこぼし防止に各話題で1回取り直す。
 *   - ログインのトークンは画面側が localStorage に保存したものを読む（更新に追従する）。自分では更新しない。
 *
 * 接続: Supabase Realtime の公開仕様（Phoenix チャンネル over WebSocket・private チャンネル）に沿った
 *       小さな自作の接続部品。外部ライブラリ・CDN は使わない。
 */
(function (root) {
  "use strict";

  var DEFAULTS = {
    url: "https://uuvsxzhpxtghojoubjcc.supabase.co",
    key: "sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr", // 公開してよい鍵（各画面にも同じものがある）
    sessionKey: "nsportal_session_v1",
    debounceMs: 300,
    minGapMs: 1500,
    deferRetryMs: 2000,
    heartbeatMs: 25000,
    tokenCheckMs: 30000,
    backoffMs: [1000, 2000, 5000, 10000, 30000, 60000]
  };

  var cfg = {};
  var handlers = {};   // topic -> [ {fn, opt, timer, lastRun, pending} ]
  var joined = {};     // topic -> true（サーバーが join を受け付けた）
  var ws = null, wsOpen = false, ref = 0, hbTimer = null, tokTimer = null, retryTimer = null, retryN = 0;
  var lastToken = null, started = false, stopped = false, everConnected = false;
  var joinRefs = {};   // topic -> ref
  var lastError = "";   // 直近の参加失敗の理由（status().error）
  var listeners = [];  // 状態の変化を知りたい画面向け

  function opt(name) { return (root.NS_RT_CONFIG && root.NS_RT_CONFIG[name] != null) ? root.NS_RT_CONFIG[name] : DEFAULTS[name]; }
  function now() { return Date.now(); }
  function safe(fn) { try { return fn(); } catch (e) { return undefined; } }

  function readSession() {
    return safe(function () { return JSON.parse(root.localStorage.getItem(opt("sessionKey"))); }) || null;
  }
  function jwtExp(t) {
    return safe(function () {
      var p = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      while (p.length % 4) p += "=";
      return JSON.parse(root.atob(p)).exp * 1000;
    }) || 0;
  }
  // 使えるトークン（期限切れ・期限間近は使わない＝画面側の更新を待つ）
  function currentToken() {
    var s = readSession();
    if (!s || !s.at) return null;
    var exp = jwtExp(s.at);
    if (exp && exp < now() + 5000) return null;
    return s.at;
  }

  function hasHandlers() { for (var k in handlers) { if (handlers[k].length) return true; } return false; }
  function emit() {
    var st = status();
    for (var i = 0; i < listeners.length; i++) safe(function () { listeners[i](st); });
  }
  function status() {
    var topics = Object.keys(handlers).filter(function (t) { return handlers[t].length; });
    var live = topics.length > 0 && topics.every(function (t) { return joined[t]; });
    return { live: !!(wsOpen && live), connected: wsOpen, topics: topics, error: lastError };
  }

  // ---- 合図の配達（まとめる・後回しにする）----
  function runHandler(h) {
    h.timer = null;
    // 裏のタブでも取り直す（別のタブで操作したあと、このタブに切り替えた時点で最新になっているように）。
    // 切り替えたときの取り直し（visibilitychange）も安全のため残す。
    var deferFn = h.opt && h.opt.defer;
    if (deferFn && safe(deferFn) === true) { // 入力中・モーダル中など → 後で
      h.timer = setTimeout(function () { runHandler(h); }, opt("deferRetryMs"));
      return;
    }
    h.pending = false;
    h.lastRun = now();
    safe(function () { var r = h.fn(); if (r && r.catch) r.catch(function () {}); });
  }
  function schedule(h, immediate) {
    if (h.timer) return; // すでに予約済み → 同じ合図はまとめる
    var wait = immediate ? 0 : Math.max(
      (h.opt && h.opt.debounceMs != null ? h.opt.debounceMs : opt("debounceMs")),
      (h.lastRun + (h.opt && h.opt.minGapMs != null ? h.opt.minGapMs : opt("minGapMs"))) - now()
    );
    h.timer = setTimeout(function () { runHandler(h); }, Math.max(0, wait));
  }
  function signal(topic) {
    var list = handlers[topic] || [];
    for (var i = 0; i < list.length; i++) schedule(list[i], false);
  }
  function refetchAll(immediate) {
    for (var t in handlers) {
      var list = handlers[t];
      for (var i = 0; i < list.length; i++) schedule(list[i], immediate);
    }
  }

  // ---- WebSocket（Phoenix v1 の JSON）----
  function send(topic, event, payload, jref) {
    if (!ws || !wsOpen) return;
    ref += 1;
    var msg = { topic: topic, event: event, payload: payload || {}, ref: String(ref) };
    if (jref) msg.join_ref = jref;
    safe(function () { ws.send(JSON.stringify(msg)); });
    return String(ref);
  }
  function joinTopic(t, token) {
    var jr = send("realtime:" + t, "phx_join", {
      config: { broadcast: { self: false, ack: false }, presence: { key: "" }, postgres_changes: [], private: true },
      access_token: token
    });
    joinRefs[t] = jr;
  }
  function onMessage(ev) {
    var m = safe(function () { return JSON.parse(ev.data); });
    if (!m || !m.topic) return;
    if (m.topic.indexOf("realtime:") !== 0) return;
    var t = m.topic.slice(9);
    if (m.event === "phx_reply") {
      if (m.payload && m.payload.status === "ok") {
        if (String(m.ref) === joinRefs[t]) {
          joined[t] = true;
          emit();
        }
      } else if (String(m.ref) === joinRefs[t]) { // join 拒否（権限なし・トークン不正など）→ 今までの定期取得に任せる
        joined[t] = false;
        var why = safe(function () { return String(m.payload.response.reason || m.payload.status).slice(0, 200); }) || "refused";
        lastError = t + ": " + why; // 原因調べ用（トークンなどの値は含まない）
        safe(function () { root.console && root.console.warn("[NsRealtime] 参加できませんでした:", lastError); });
        emit();
      }
    } else if (m.event === "broadcast") {
      signal(t);
    } else if (m.event === "phx_close" || m.event === "phx_error") {
      // 話題が閉じた → 接続ごと作り直す（つながるまでは今までの定期取得に任せる）
      closeSocket();
      scheduleReconnect();
    }
  }
  function cleanupSocket() {
    wsOpen = false;
    joined = {}; joinRefs = {};
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    ws = null;
    emit();
  }
  function scheduleReconnect() {
    if (stopped || retryTimer || !hasHandlers()) return;
    var b = opt("backoffMs");
    var wait = b[Math.min(retryN, b.length - 1)];
    retryN += 1;
    retryTimer = setTimeout(function () { retryTimer = null; connect(); }, wait);
  }
  function connect() {
    if (stopped || ws || !hasHandlers()) return;
    if (typeof root.WebSocket !== "function") return; // 非対応 → 何もしない（今までどおり）
    var token = currentToken();
    if (!token) { // 未ログイン・期限切れ → 接続しない（トークン更新を見張って後で再試行）
      ensureTokenWatch();
      return;
    }
    var wsUrl = opt("url").replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + encodeURIComponent(opt("key")) + "&vsn=1.0.0";
    var sock;
    try { sock = new root.WebSocket(wsUrl); } catch (e) { scheduleReconnect(); return; }
    ws = sock;
    sock.onopen = function () {
      if (ws !== sock) return;
      wsOpen = true; retryN = 0; lastToken = token;
      var wasReconnect = everConnected; everConnected = true;
      hbTimer = setInterval(function () { send("phoenix", "heartbeat", {}); }, opt("heartbeatMs"));
      Object.keys(handlers).forEach(function (t) { if (handlers[t].length) joinTopic(t, token); });
      ensureTokenWatch();
      emit();
      if (wasReconnect) refetchAll(false); // つながらなかった間の取りこぼしを1回取り直す
    };
    sock.onmessage = function (ev) { if (ws === sock) onMessage(ev); };
    sock.onclose = function () { if (ws === sock) { cleanupSocket(); scheduleReconnect(); } };
    sock.onerror = function () { /* close で処理 */ };
  }
  function ensureTokenWatch() {
    if (tokTimer) return;
    tokTimer = setInterval(checkToken, opt("tokenCheckMs"));
  }
  // 画面側がトークンを更新したら、つなぎ直さずに新しいトークンを渡す。ログアウトしたら切る。
  function checkToken() {
    if (stopped) return;
    var t = currentToken();
    if (!ws) { if (t && !retryTimer) { retryN = 0; connect(); } return; }
    if (!t) { // ログアウト or 期限切れ（更新待ち）
      if (!readSession()) { closeSocket(); }
      return;
    }
    if (t !== lastToken && wsOpen) {
      lastToken = t;
      Object.keys(joined).forEach(function (topic) { send("realtime:" + topic, "access_token", { access_token: t }); });
    }
  }
  function closeSocket() {
    var s = ws;
    if (!s) return;
    ws = null;
    safe(function () { s.onclose = null; s.close(); });
    cleanupSocket();
  }

  // ---- 公開 API ----
  function on(topic, fn, options) {
    if (typeof topic !== "string" || topic.indexOf("ns:") !== 0 || typeof fn !== "function") return function () {};
    var h = { fn: fn, opt: options || {}, timer: null, lastRun: 0, pending: false };
    (handlers[topic] = handlers[topic] || []).push(h);
    if (!started) start();
    if (ws && wsOpen) { if (!joined[topic] && !joinRefs[topic]) joinTopic(topic, lastToken || currentToken()); }
    else connect();
    return function off() {
      var l = handlers[topic] || [];
      var i = l.indexOf(h);
      if (i >= 0) l.splice(i, 1);
      if (h.timer) { clearTimeout(h.timer); h.timer = null; }
    };
  }
  function start() {
    started = true;
    if (root.document && root.document.addEventListener) {
      root.document.addEventListener("visibilitychange", function () {
        if (root.document.hidden) return;
        // 表に戻った: 保留中・取りこぼしの可能性があるものを1回取り直す。つながっていなければ再接続も試す。
        refetchAll(false);
        if (!ws) { retryN = 0; if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } connect(); }
      });
    }
    if (root.addEventListener) {
      root.addEventListener("storage", function (e) { if (!e || e.key === opt("sessionKey")) checkToken(); });
      root.addEventListener("online", function () { if (!ws) { retryN = 0; connect(); } });
    }
  }
  // 入力中か（入力欄・選択欄・編集できる欄にカーソルがある）。defer に渡して使う: { defer: NsRealtime.typing }
  function typing() {
    var a = root.document && root.document.activeElement;
    if (!a) return false;
    var tag = (a.tagName || "").toUpperCase();
    return tag === "TEXTAREA" || tag === "SELECT" || a.isContentEditable === true ||
      (tag === "INPUT" && !/^(button|checkbox|radio|submit|reset|file|image|range|color)$/i.test(a.type || "text"));
  }
  function onStatus(fn) { if (typeof fn === "function") listeners.push(fn); }
  function stop() { stopped = true; closeSocket(); if (retryTimer) clearTimeout(retryTimer); if (tokTimer) clearInterval(tokTimer); }

  root.NsRealtime = {
    on: on,
    onStatus: onStatus,
    typing: typing,
    poke: function () { safe(checkToken); },   // ログイン直後などに、トークンを今すぐ確認して接続を始める
    isLive: function () { return status().live; },
    status: status,
    stop: stop,
    _cfg: cfg
  };
})(typeof window !== "undefined" ? window : globalThis);
