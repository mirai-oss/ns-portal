/* ============================================================
   入力欄の共通部品（担当F 2026-11-30）
   ① 項目名を枠の線の上に出す（フローティングラベル）。欄の中の文字とは重ならない
   ② 選択肢が8件以上のプルダウンは、押すと「文字で絞り込める一覧」を開く（見た目と値の持ち方は元の select のまま）
   ③ data-ns-money を付けた金額の欄は、打ち終わりに半角のカンマ付きへ整える（保存する値は window.NsForm.raw() で数字だけにする）
   使い方: ページの本体のスクリプトより前か後に、このファイルを読み込む行を1つ足すだけ。画面の作り直しにも追従する。
   外したい所は、その欄か外側の要素に data-ns-plain を付ける。表の中・絞り込み用の欄（.toolbar など）・チェックやラジオは変えない。
   ============================================================ */
(function () {
  if (typeof window === "undefined" || window.__nsForm) return;
  window.__nsForm = true;
  var SKIP = "table,[data-ns-plain],.toolbar,.toolbar-top,.chiprow,.filters,.tabrow";
  var FLOAT_TYPES = /^(text|email|tel|url|number|password|date|month|time|datetime-local|week)$/;
  var ALWAYS_UP = /^(date|month|time|datetime-local|week)$/;
  var MIN_OPTIONS = 8;
  var tracked = [];

  /* ---------- ③ 金額 ---------- */
  function raw(v) {
    var s = String(v == null ? "" : v).normalize("NFKC").trim().replace(/[−‐‑‒–—―ー▲△]/g, "-");
    var n = s.replace(/[,、\s¥\\円]/g, "");
    return /^-?\d+(\.\d+)?\.?$/.test(n) ? n.replace(/\.$/, "") : String(v == null ? "" : v).trim();
  }
  function format(v) {
    var n = raw(v), m = n.match(/^(-?)(\d+)(\.\d+)?$/);
    if (!m) return String(v == null ? "" : v);
    return m[1] + m[2].replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (m[3] || "");
  }
  window.NsForm = { raw: raw, format: format, refresh: function () { scan(); } };
  function formatMoney(el) { var f = format(el.value); if (f !== el.value) el.value = f; }

  /* ---------- 見た目 ---------- */
  var css = "[data-nsf-c]{margin-top:10px!important;min-height:44px}" +
    "[data-nsf-l]{position:absolute!important;z-index:2;margin:0!important;padding:0 4px!important;width:auto!important;white-space:nowrap;pointer-events:none;line-height:18px!important;font-size:12px!important;border-radius:4px;transition:top .12s,font-size .12s}" +
    "[data-nsf-l][data-nsf-down]{font-size:13px!important;background:transparent!important}" +
    "input[data-ns-money]{text-align:right}" +
    ".nsc-pop{position:fixed;z-index:10001;background:#fff;color:#1d2733;border:1px solid #c9d1de;border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.25);display:flex;flex-direction:column;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Noto Sans JP',sans-serif;text-align:left}" +
    ".nsc-pop input{margin:8px!important;padding:10px 12px!important;font-size:16px!important;border:1px solid #c9d1de!important;border-radius:8px!important;width:auto!important;background:#fff!important;color:#1d2733!important;outline:none}" +
    ".nsc-list{overflow:auto;flex:1;padding-bottom:4px}.nsc-g{padding:8px 14px 4px;font-size:11px;color:#67748a;font-weight:700}" +
    ".nsc-o{padding:10px 14px;font-size:14px;cursor:pointer;line-height:1.5}.nsc-o.on{background:#e8f0fd}.nsc-o.sel{font-weight:700}.nsc-o.sel:after{content:' ✓';color:#1f5fbf}.nsc-o.off{color:#9aa5b5;cursor:default}.nsc-none{padding:12px 14px;font-size:13px;color:#67748a}" +
    "@media(prefers-color-scheme:dark){.nsc-pop{background:#282521;color:#f0ece5;border-color:#4a453c}.nsc-pop input{background:#1d1b18!important;color:#f0ece5!important;border-color:#4a453c!important}.nsc-o.on{background:#3a4660}.nsc-g,.nsc-none{color:#a29a8c}}";
  var style = document.createElement("style"); style.id = "ns-form-style"; style.textContent = css;

  /* ---------- ① 項目名 ---------- */
  function floatable(el) {
    if (el.closest(SKIP)) return false;
    if (el.tagName === "INPUT") return FLOAT_TYPES.test(el.type);
    if (el.tagName === "SELECT") return !el.multiple && el.size <= 1;
    return el.tagName === "TEXTAREA";
  }
  function labelFor(el) {
    var p = el.parentElement; if (!p) return null;
    var l = null;
    if (el.id) l = Array.prototype.find.call(p.children, function (c) { return c.tagName === "LABEL" && c.htmlFor === el.id; });
    if (!l && el.previousElementSibling && el.previousElementSibling.tagName === "LABEL") l = el.previousElementSibling;
    if (!l || l.querySelector("input,select,textarea,button") || !l.textContent.trim()) return null;
    return l;
  }
  function background(el) {
    for (var n = el; n; n = n.parentElement) {
      var c = getComputedStyle(n).backgroundColor;
      if (c && c !== "transparent" && !/rgba\([^)]*,\s*0\)$/.test(c)) return c;
    }
    return "#fff";
  }
  function attach(el) {
    var p = el.parentElement;
    if (el.hasAttribute("data-nsf-c") || el.hasAttribute("data-nsf-no") || !p || !floatable(el)) return;
    var l = labelFor(el); if (!l) return;
    if (l.hasAttribute("data-nsf-l")) return; // 1つの項目名は1つの欄にだけ
    if (!el.offsetWidth) return; // 隠れている欄は、表示されてから
    var wrap = l.style.whiteSpace; l.style.whiteSpace = "nowrap";
    var range = document.createRange(); range.selectNodeContents(l);
    var textWidth = range.getBoundingClientRect().width; l.style.whiteSpace = wrap;
    if (textWidth * 1.08 > el.offsetWidth - 16) { el.setAttribute("data-nsf-no", "1"); return; } // 長すぎる項目名は今のまま
    // 項目名の位置の基準にする。固定表示などの位置指定がある枠は変えない
    if (getComputedStyle(p).position === "static") p.style.position = "relative";
    p.setAttribute("data-nsf", "1"); el.setAttribute("data-nsf-c", "1"); l.setAttribute("data-nsf-l", "1");
    var rec = { el: el, label: l, bg: background(p) };
    tracked.push(rec); place(rec);
  }
  function place(r) {
    var el = r.el, l = r.label;
    if (!el.offsetWidth) return;
    var up = document.activeElement === el || el.value !== "" || el.tagName === "SELECT" || ALWAYS_UP.test(el.type) || !!el.getAttribute("placeholder");
    var top = up ? el.offsetTop - 9 : el.offsetTop + (el.tagName === "TEXTAREA" ? 12 : Math.max(0, (el.offsetHeight - 18) / 2));
    if (l.style.top !== top + "px") l.style.top = top + "px";
    var left = el.offsetLeft + 8 + "px"; if (l.style.left !== left) l.style.left = left;
    if (up) { l.removeAttribute("data-nsf-down"); l.style.background = r.bg; }
    else { l.setAttribute("data-nsf-down", "1"); l.style.background = "transparent"; }
  }
  function update(el) { tracked.forEach(function (r) { if (r.el === el) place(r); }); }
  function scan() {
    document.querySelectorAll("input,select,textarea").forEach(attach);
    document.querySelectorAll("input[data-ns-money]").forEach(function (el) { if (document.activeElement !== el) formatMoney(el); });
  }

  /* ---------- ② 絞り込めるプルダウン ---------- */
  var pop = null;
  function searchable(s) {
    // data-ns-search を付けた場所の中は、表や絞り込み欄の中のプルダウンも検索できる（2026-12-01 担当C・請求書の画面）
    return s && s.tagName === "SELECT" && !s.multiple && s.size <= 1 && !s.disabled && s.options.length >= (s.closest("[data-ns-search-all]") ? 2 : MIN_OPTIONS) && (!s.closest(SKIP) || !!s.closest("[data-ns-search]"));
  }
  var norm = function (t) {
    return String(t).normalize("NFKC").toLowerCase().replace(/[ァ-ヶ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 96); }).replace(/\s+/g, "");
  };
  function close(focusBack) {
    if (!pop) return;
    var s = pop.select; pop.el.remove(); pop = null;
    if (focusBack && s.isConnected) { s.focus({ preventScroll: true }); }
  }
  function position() {
    if (!pop) return;
    var s = pop.select; if (!s.isConnected) { close(false); return; }
    var r = s.getBoundingClientRect(), vw = window.innerWidth, vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight, e = pop.el.style;
    if (vw < 600) { e.left = "8px"; e.right = "8px"; e.width = "auto"; e.top = "8px"; e.bottom = "auto"; e.maxHeight = Math.max(220, vh - 16) + "px"; return; }
    var w = Math.min(Math.max(r.width, 280), vw - 16);
    e.width = w + "px"; e.left = Math.max(8, Math.min(r.left, vw - w - 8)) + "px";
    var below = vh - r.bottom - 12, above = r.top - 12;
    if (below >= 260 || below >= above) { e.top = r.bottom + 4 + "px"; e.bottom = "auto"; e.maxHeight = Math.min(380, Math.max(180, below)) + "px"; }
    else { e.top = "auto"; e.bottom = window.innerHeight - r.top + 4 + "px"; e.maxHeight = Math.min(380, above) + "px"; }
  }
  function choose(opt) {
    var s = pop.select; close(true);
    if (!s.isConnected || s.selectedIndex === opt.index) return;
    s.selectedIndex = opt.index;
    s.dispatchEvent(new Event("input", { bubbles: true }));
    s.dispatchEvent(new Event("change", { bubbles: true }));
    update(s);
  }
  function draw() {
    var q = norm(pop.input.value), list = pop.list; list.textContent = ""; pop.items = [];
    var lastGroup = null;
    Array.prototype.forEach.call(pop.select.options, function (o) {
      var group = o.parentElement.tagName === "OPTGROUP" ? o.parentElement.label : "";
      if (q && norm(o.textContent + " " + group).indexOf(q) < 0) return;
      if (group && group !== lastGroup) { var g = document.createElement("div"); g.className = "nsc-g"; g.textContent = group; list.appendChild(g); }
      lastGroup = group;
      var d = document.createElement("div"); d.setAttribute("role", "option");
      d.className = "nsc-o" + (o.index === pop.select.selectedIndex ? " sel" : "") + (o.disabled ? " off" : "");
      d.textContent = o.textContent || "（空欄）";
      if (!o.disabled) {
        var i = pop.items.length; pop.items.push({ opt: o, node: d });
        d.addEventListener("mousemove", function () { highlight(i, false); });
        d.addEventListener("click", function () { choose(o); });
      }
      list.appendChild(d);
    });
    if (!pop.items.length) { var n = document.createElement("div"); n.className = "nsc-none"; n.textContent = "該当がありません"; list.appendChild(n); }
    var cur = pop.items.findIndex(function (x) { return x.opt.index === pop.select.selectedIndex; });
    highlight(q || cur < 0 ? 0 : cur, true);
  }
  function highlight(i, scroll) {
    if (!pop.items.length) return;
    pop.index = Math.max(0, Math.min(i, pop.items.length - 1));
    pop.items.forEach(function (x, j) { x.node.classList.toggle("on", j === pop.index); });
    if (scroll) { var n = pop.items[pop.index].node; pop.list.scrollTop = Math.max(0, n.offsetTop - pop.list.offsetTop - pop.list.clientHeight / 2); }
  }
  function open(s, first) {
    close(false);
    var el = document.createElement("div"); el.className = "nsc-pop"; el.setAttribute("role", "dialog");
    var input = document.createElement("input"); input.type = "text"; input.placeholder = "文字を打って絞り込み"; input.setAttribute("data-ns-plain", "1"); input.autocomplete = "off"; input.value = first || "";
    var list = document.createElement("div"); list.className = "nsc-list"; list.setAttribute("role", "listbox");
    el.appendChild(input); el.appendChild(list);
    (s.closest("dialog") || document.body).appendChild(el);
    pop = { el: el, input: input, list: list, select: s, items: [], index: 0 };
    position(); draw();
    input.addEventListener("input", draw);
    input.addEventListener("keydown", function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "ArrowDown") { e.preventDefault(); highlight(pop.index + 1, true); }
      else if (e.key === "ArrowUp") { e.preventDefault(); highlight(pop.index - 1, true); }
      else if (e.key === "Enter") { e.preventDefault(); if (pop.items.length) choose(pop.items[pop.index].opt); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
      else if (e.key === "Tab") { close(true); }
    });
    input.focus({ preventScroll: true });
  }

  function start() {
    (document.head || document.documentElement).appendChild(style);
    document.addEventListener("mousedown", function (e) {
      if (pop && !pop.el.contains(e.target) && e.target !== pop.select) close(false);
      if (e.button === 0 && searchable(e.target)) { e.preventDefault(); e.target.focus({ preventScroll: true }); open(e.target, ""); }
    }, true);
    var touch = null;
    document.addEventListener("touchstart", function (e) { var t = e.touches[0]; touch = t ? { x: t.clientX, y: t.clientY } : null; }, { capture: true, passive: true });
    document.addEventListener("touchend", function (e) {
      if (!searchable(e.target) || !touch) return;
      var t = e.changedTouches[0];
      if (Math.abs(t.clientX - touch.x) > 10 || Math.abs(t.clientY - touch.y) > 10) return; // 画面を送る操作は開かない
      e.preventDefault(); open(e.target, "");
    }, { capture: true, passive: false });
    document.addEventListener("keydown", function (e) {
      if (!searchable(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      var typed = e.key.length === 1 && e.key !== " ";
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp" || typed) { e.preventDefault(); open(e.target, typed ? e.key : ""); }
    }, true);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", function (e) { if (pop && !pop.el.contains(e.target)) position(); }, true);
    document.addEventListener("focusin", function (e) { update(e.target); });
    document.addEventListener("focusout", function (e) {
      var el = e.target; if (el.matches && el.matches("input[data-ns-money]")) formatMoney(el);
      setTimeout(function () { update(el); }, 0);
    });
    document.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing && e.target.matches && e.target.matches("input[data-ns-money]")) formatMoney(e.target); }, true);
    document.addEventListener("input", function (e) { update(e.target); });
    document.addEventListener("change", function (e) { update(e.target); });
    var queued = false;
    new MutationObserver(function () { if (queued) return; queued = true; requestAnimationFrame(function () { queued = false; scan(); }); })
      .observe(document.body, { childList: true, subtree: true });
    // プログラムで値や表示が変わった場合に追いつく
    setInterval(function () {
      tracked = tracked.filter(function (r) { return r.el.isConnected; });
      tracked.forEach(place);
      if (pop && !pop.select.isConnected) close(false);
      scan();
    }, 400);
    scan();
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
