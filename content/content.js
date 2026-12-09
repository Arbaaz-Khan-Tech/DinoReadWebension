// Side Reader Translate — content script.
// Runs in web pages and inside our own PDF viewer (viewer/viewer.html).
// Provides: paragraph extraction for the side panel, selection toolbar, translate bubble,
// persistent highlights with notes, and scroll sync.
(() => {
  if (window.__RT_LOADED) return;
  window.__RT_LOADED = true;

  const IS_VIEWER = location.protocol === "chrome-extension:" && location.pathname.endsWith("/viewer/viewer.html");
  const COLORS = { yellow: "#ffe066", green: "#9be59b", blue: "#9fd3ff", pink: "#ffb3d1", orange: "#ffc078" };
  const BLOCK = "p,h1,h2,h3,h4,h5,h6,li,blockquote,dd,dt,figcaption,pre,td,th,caption,summary";
  const SKIP = "script,style,noscript,svg,canvas,textarea,input,select,nav,[aria-hidden='true'],[hidden],.rt-ui";
  const CTX = 48;

  let settings = { targetLang: "en", selectionToolbar: true, highlightColor: "yellow", theme: "auto", hoverMode: false };
  let myTabId = null;
  let paragraphs = []; // [{id, el}]
  let highlights = []; // stored items for this page

  chrome.storage.sync.get("settings").then(({ settings: s }) => Object.assign(settings, s || {}));
  if (IS_VIEWER) chrome.tabs.getCurrent((t) => (myTabId = t?.id ?? null));

  // ---------- page identity ----------
  function pageKey() {
    if (IS_VIEWER) return window.RT_PAGE_KEY || null;
    const u = new URL(location.href);
    u.hash = "";
    return u.href;
  }
  const pageTitle = () => (IS_VIEWER ? window.RT_PAGE_TITLE : document.title) || location.href;
  const pageUrl = () => (IS_VIEWER ? window.RT_SOURCE_URL || location.href : location.href);
  const storeKey = () => "hl:" + pageKey();

  // ---------- messaging ----------
  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);
  const translate = (text, opts = {}) => send({ type: "rt-translate", text, ...opts });

  // ---------- storage ----------
  async function loadHighlights() {
    if (!pageKey()) return [];
    const data = (await chrome.storage.local.get(storeKey()))[storeKey()];
    return data?.items || [];
  }
  async function writeHighlights(items) {
    const k = storeKey();
    if (!items.length) return chrome.storage.local.remove(k);
    await chrome.storage.local.set({
      [k]: { key: pageKey(), url: pageUrl(), title: pageTitle(), pdf: IS_VIEWER, updatedAt: Date.now(), items }
    });
  }
  async function addHighlight(item) {
    const items = await loadHighlights();
    items.push(item);
    highlights = items;
    await writeHighlights(items);
  }
  async function patchHighlight(id, patch) {
    const items = await loadHighlights();
    const it = items.find((h) => h.id === id);
    if (!it) return;
    Object.assign(it, patch);
    highlights = items;
    await writeHighlights(items);
  }
  async function deleteHighlight(id) {
    const items = (await loadHighlights()).filter((h) => h.id !== id);
    highlights = items;
    await writeHighlights(items);
  }

  // ---------- text model ----------
  function anchorRoot(node) {
    if (IS_VIEWER) {
      const el = node.nodeType === 1 ? node : node.parentElement;
      return el?.closest(".textLayer") || null;
    }
    return document.body;
  }
  const pageOf = (root) => (IS_VIEWER ? Number(root?.closest("[data-page-number]")?.dataset.pageNumber) || null : null);

  function collectText(root) {
    const nodes = [];
    let full = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest("script,style,noscript,textarea,.rt-ui")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      nodes.push({ node: n, start: full.length, end: full.length + n.data.length });
      full += n.data;
    }
    return { full, nodes };
  }

  function offsetOf(model, container, offset) {
    if (container.nodeType === 3) {
      const n = model.nodes.find((x) => x.node === container);
      if (n) return n.start + offset;
    }
    const ref = container.nodeType === 3 ? container : container.childNodes[offset];
    if (ref) {
      for (const n of model.nodes) {
        if (n.node === ref || ref.contains?.(n.node) || ref.compareDocumentPosition(n.node) & Node.DOCUMENT_POSITION_FOLLOWING) {
          return n.start;
        }
      }
      return model.full.length;
    }
    // offset past last child: position after everything inside container
    let pos = 0;
    for (const n of model.nodes) {
      if (container.contains(n.node) || container.compareDocumentPosition(n.node) & Node.DOCUMENT_POSITION_PRECEDING) pos = n.end;
      else break;
    }
    return pos;
  }

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  function flexibleRegex(text) {
    // Whitespace-insensitive match (PDF text layers often drop/insert spaces).
    const chars = text.replace(/\s+/g, "");
    if (!chars) return null;
    return new RegExp(Array.from(chars).map(escapeRe).join("\\s*"), "g");
  }

  function locate(model, anchor) {
    const { full } = model;
    const candidates = [];
    let i = full.indexOf(anchor.text);
    while (i !== -1 && candidates.length < 200) {
      candidates.push([i, i + anchor.text.length]);
      i = full.indexOf(anchor.text, i + 1);
    }
    if (!candidates.length) {
      const re = flexibleRegex(anchor.text);
      if (re) for (const m of full.matchAll(re)) {
        candidates.push([m.index, m.index + m[0].length]);
        if (candidates.length >= 200) break;
      }
    }
    if (!candidates.length) return null;
    const score = ([s, e]) => {
      let sc = 0;
      const pre = full.slice(Math.max(0, s - CTX), s);
      const suf = full.slice(e, e + CTX);
      if (anchor.prefix && pre.endsWith(anchor.prefix.slice(-20))) sc += 2;
      if (anchor.suffix && suf.startsWith(anchor.suffix.slice(0, 20))) sc += 2;
      if (anchor.prefix && pre.replace(/\s/g, "").endsWith(anchor.prefix.replace(/\s/g, "").slice(-12))) sc += 1;
      if (anchor.suffix && suf.replace(/\s/g, "").startsWith(anchor.suffix.replace(/\s/g, "").slice(0, 12))) sc += 1;
      if (typeof anchor.start === "number") sc -= Math.min(1, Math.abs(anchor.start - s) / 100000);
      return sc;
    };
    candidates.sort((a, b) => score(b) - score(a));
    return candidates[0];
  }

  function wrap(model, s, e, h) {
    const marks = [];
    for (const n of model.nodes) {
      if (n.end <= s || n.start >= e) continue;
      const a = Math.max(s, n.start) - n.start;
      const b = Math.min(e, n.end) - n.start;
      if (b <= a) continue;
      let target = n.node;
      if (!target.parentNode) continue;
      const slice = target.data.slice(a, b);
      if (!slice.trim() && /^(TABLE|TBODY|THEAD|TR|UL|OL|SELECT)$/.test(target.parentNode.nodeName)) continue;
      if (b < target.data.length) target.splitText(b);
      if (a > 0) target = target.splitText(a);
      const mark = document.createElement("mark");
      mark.className = "rt-hl";
      mark.dataset.rtId = h.id;
      mark.dataset.color = h.color;
      if (h.note) mark.title = h.note;
      target.parentNode.insertBefore(mark, target);
      mark.appendChild(target);
      marks.push(mark);
    }
    return marks;
  }

  function unwrap(id) {
    document.querySelectorAll(`mark.rt-hl[data-rt-id="${CSS.escape(id)}"]`).forEach((m) => {
      const parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      m.remove();
      parent.normalize();
    });
  }

  const isPainted = (id) => !!document.querySelector(`mark.rt-hl[data-rt-id="${CSS.escape(id)}"]`);

  function paint(h, root) {
    if (isPainted(h.id)) return true;
    root = root || document.body;
    const model = collectText(root);
    const pos = locate(model, h);
    if (!pos) return false;
    return wrap(model, pos[0], pos[1], h).length > 0;
  }

  async function restoreHighlights(root, page) {
    highlights = await loadHighlights();
    let missing = 0;
    for (const h of highlights) {
      if (IS_VIEWER && h.page && page && h.page !== page) continue;
      if (!paint(h, root)) missing++;
    }
    return missing;
  }

  function anchorFromRange(range) {
    const root = anchorRoot(range.commonAncestorContainer);
    if (!root) return null;
    const model = collectText(root);
    let s = offsetOf(model, range.startContainer, range.startOffset);
    let e = offsetOf(model, range.endContainer, range.endOffset);
    // trim whitespace
    while (s < e && /\s/.test(model.full[s])) s++;
    while (e > s && /\s/.test(model.full[e - 1])) e--;
    if (e <= s) return null;
    return {
      root, model, s, e,
      text: model.full.slice(s, e),
      prefix: model.full.slice(Math.max(0, s - CTX), s),
      suffix: model.full.slice(e, e + CTX),
      start: s,
      page: pageOf(root)
    };
  }

  async function createHighlight(range, { color, translation, quote } = {}) {
    if (!pageKey()) return null;
    const a = anchorFromRange(range);
    if (!a) return null;
    const h = {
      id: crypto.randomUUID(),
      text: a.text,
      quote: (quote || range.toString()).replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim() || a.text,
      prefix: a.prefix,
      suffix: a.suffix,
      start: a.start,
      page: a.page,
      color: color || settings.highlightColor || "yellow",
      note: "",
      translation: translation || "",
      targetLang: settings.targetLang,
      createdAt: Date.now()
    };
    wrap(a.model, a.s, a.e, h);
    await addHighlight(h);
    window.getSelection()?.removeAllRanges();
    savedRange = null;
    hideToolbar();
    if (!h.translation) {
      const r = await translate(h.quote);
      if (r?.ok) await patchHighlight(h.id, { translation: r.translation, sourceLang: r.detected });
    }
    return h;
  }

  // React to edits made from the side panel / library.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes.settings) Object.assign(settings, changes.settings.newValue || {});
    if (area !== "local" || !pageKey() || !changes[storeKey()]) return;
    const next = changes[storeKey()].newValue?.items || [];
    const nextIds = new Set(next.map((h) => h.id));
    for (const old of highlights) if (!nextIds.has(old.id)) unwrap(old.id);
    for (const h of next) {
      document.querySelectorAll(`mark.rt-hl[data-rt-id="${CSS.escape(h.id)}"]`).forEach((m) => {
        m.dataset.color = h.color;
        m.title = h.note || "";
      });
    }
    highlights = next;
  });

  // ---------- paragraph extraction (web pages) ----------
  function visible(el) {
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  }

  function pickRoot(scope) {
    if (scope === "all") return document.body;
    const cands = [...document.querySelectorAll("article, main, [role='main'], #content, .content, .post, .article")];
    const bodyLen = (document.body.innerText || "").length || 1;
    let best = null, bestLen = 0;
    for (const c of cands) {
      const len = (c.innerText || "").length;
      if (len > bestLen) { best = c; bestLen = len; }
    }
    return best && bestLen > 400 && bestLen / bodyLen > 0.25 ? best : document.body;
  }

  function directText(el) {
    let t = "";
    for (const c of el.childNodes) if (c.nodeType === 3) t += c.data;
    return t.trim();
  }

  function extractParagraphs(scope) {
    document.querySelectorAll("[data-rt-pid]").forEach((el) => el.removeAttribute("data-rt-pid"));
    const root = pickRoot(scope);
    const out = [];
    paragraphs = [];
    const els = root.querySelectorAll(BLOCK + ",div,span.paragraph");
    for (const el of els) {
      if (el.closest(SKIP)) continue;
      const isBlock = el.matches(BLOCK);
      if (!isBlock) {
        if (directText(el).length < 20) continue;
        if (el.querySelector(BLOCK)) continue;
      } else if ([...el.querySelectorAll(BLOCK)].some((c) => (c.innerText || "").trim())) {
        continue; // a more specific block inside will be taken instead
      }
      if (out.length && paragraphs[paragraphs.length - 1].el.contains(el)) continue;
      if (!visible(el)) continue;
      const text = (el.innerText || "").replace(/[ \t ]+/g, " ").replace(/\n{2,}/g, "\n").trim();
      if (text.length < 2 || !/\p{L}/u.test(text)) continue;
      const id = "p" + out.length;
      el.dataset.rtPid = id;
      paragraphs.push({ id, el });
      out.push({ id, text, tag: el.tagName.toLowerCase() });
      if (out.length >= 4000) break;
    }
    return { paragraphs: out, rootIsMain: root !== document.body };
  }

  function flash(el) {
    el.classList.remove("rt-flash");
    void el.offsetWidth;
    el.classList.add("rt-flash");
    setTimeout(() => el.classList.remove("rt-flash"), 1600);
  }

  function scrollToParagraph(id) {
    const p = paragraphs.find((x) => x.id === id);
    if (!p) return false;
    ignoreScrollUntil = Date.now() + 900;
    p.el.scrollIntoView({ behavior: "smooth", block: "center" });
    flash(p.el);
    return true;
  }

  // Scroll sync: tell the side panel which paragraph is at the top of the viewport.
  let ignoreScrollUntil = 0;
  let lastVisible = null;
  let scrollTimer = null;
  function reportVisible() {
    if (IS_VIEWER || !paragraphs.length || Date.now() < ignoreScrollUntil) return;
    let id = null;
    for (const p of paragraphs) {
      const r = p.el.getBoundingClientRect();
      if (r.bottom > 70 && r.height) { id = p.id; break; }
    }
    if (id && id !== lastVisible) {
      lastVisible = id;
      send({ type: "rt-visible", id });
    }
  }
  if (!IS_VIEWER) {
    window.addEventListener("scroll", () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(reportVisible, 150);
    }, { passive: true });
  }

  // ---------- UI (shadow DOM so page CSS can't break it) ----------
  const host = document.createElement("div");
  host.className = "rt-ui";
  host.style.cssText = "all:initial;position:absolute;top:0;left:0;width:0;height:0;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .box { position: absolute; background: var(--bg); color: var(--fg); border: 1px solid var(--bd);
      border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.22); font-size: 14px; line-height: 1.45; }
    .light { --bg:#fff; --fg:#1d2330; --mut:#6b7280; --bd:#e3e6ec; --hov:#f1f3f7; --acc:#3b6cf6; }
    .dark  { --bg:#1f232b; --fg:#e8eaf0; --mut:#9aa3b2; --bd:#343a46; --hov:#2b303a; --acc:#7aa2ff; }
    .tb { display: flex; align-items: center; gap: 2px; padding: 4px; }
    button { all: unset; cursor: pointer; padding: 5px 7px; border-radius: 7px; display: inline-flex; align-items: center;
      gap: 4px; font-size: 13px; color: var(--fg); }
    button:hover { background: var(--hov); }
    .dot { width: 16px; height: 16px; border-radius: 50%; padding: 0; margin: 0 2px; border: 2px solid transparent; }
    .dot:hover { border-color: var(--fg); background-clip: padding-box; }
    .sep { width: 1px; height: 18px; background: var(--bd); margin: 0 3px; }
    .bubble { width: min(420px, 92vw); padding: 12px 14px; }
    .orig { color: var(--mut); font-size: 12.5px; max-height: 70px; overflow: auto; margin-bottom: 6px; }
    .tr { font-size: 15px; white-space: pre-wrap; max-height: 280px; overflow: auto; }
    .meta { color: var(--mut); font-size: 11.5px; margin-top: 6px; }
    .dict { margin-top: 8px; font-size: 12.5px; border-top: 1px solid var(--bd); padding-top: 6px; }
    .dict b { color: var(--acc); font-weight: 600; margin-right: 4px; }
    .row { display: flex; gap: 2px; margin-top: 8px; flex-wrap: wrap; }
    textarea { width: 100%; min-height: 64px; resize: vertical; border: 1px solid var(--bd); border-radius: 8px;
      background: var(--bg); color: var(--fg); padding: 6px 8px; font-size: 13px; margin-top: 6px; }
    .err { color: #e5484d; }
    .spin { display:inline-block; width:12px; height:12px; border:2px solid var(--bd); border-top-color: var(--acc);
      border-radius:50%; animation: s .8s linear infinite; }
    @keyframes s { to { transform: rotate(360deg); } }
    .tip { width: min(460px, 90vw); padding: 10px 12px; font-size: 14.5px; white-space: pre-wrap; pointer-events: none;
      border-left: 4px solid var(--acc); max-height: 40vh; overflow: hidden; }
    .tip .lbl { display: block; font-size: 11px; color: var(--mut); margin-bottom: 3px; text-transform: uppercase; letter-spacing: .05em; }
    .hidden { display: none !important; }
  </style>
  <div class="box tb hidden" id="toolbar"></div>
  <div class="box bubble hidden" id="bubble"></div>
  <div class="box tip hidden" id="tip"></div>`;
  const $tb = shadow.getElementById("toolbar");
  const $bubble = shadow.getElementById("bubble");
  const $tip = shadow.getElementById("tip");
  const mount = () => { if (!host.isConnected) (document.body || document.documentElement).appendChild(host); };

  function themeClass() {
    if (settings.theme === "dark") return "dark";
    if (settings.theme === "light") return "light";
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  for (const el of [$tb, $bubble]) el.addEventListener("mousedown", (e) => {
    if (!["TEXTAREA", "SELECT"].includes(e.target.tagName)) e.preventDefault();
  });

  function place(el, rect) {
    mount();
    el.classList.remove("hidden", "light", "dark");
    el.classList.add(themeClass());
    const sx = window.scrollX, sy = window.scrollY;
    const w = el.offsetWidth, h = el.offsetHeight;
    let left = rect.left + sx + rect.width / 2 - w / 2;
    left = Math.max(sx + 8, Math.min(left, sx + document.documentElement.clientWidth - w - 8));
    let top = rect.top + sy - h - 8;
    if (top < sy + 4) top = rect.bottom + sy + 8;
    el.style.left = left + "px";
    el.style.top = top + "px";
  }

  const hideToolbar = () => $tb.classList.add("hidden");
  const hideBubble = () => { $bubble.classList.add("hidden"); $bubble.innerHTML = ""; };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function speak(text, lang) {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (lang && lang !== "auto") u.lang = lang;
    speechSynthesis.speak(u);
  }

  let savedRange = null;
  let savedText = "";

  function showToolbar(range) {
    savedRange = range.cloneRange();
    $tb.innerHTML = `
      <button data-act="translate" title="Translate (Alt+Y)">🌐 Translate</button>
      <span class="sep"></span>
      ${Object.entries(COLORS).map(([k, c]) => `<button class="dot" data-act="hl" data-color="${k}" title="Highlight ${k} (Alt+H)" style="background:${c}"></button>`).join("")}
      <span class="sep"></span>
      <button data-act="speak" title="Read aloud">🔊</button>
      <button data-act="copy" title="Copy">📋</button>`;
    place($tb, range.getBoundingClientRect());
  }

  $tb.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || !savedRange || savedRange.collapsed) return;
    const text = savedRange.toString().trim();
    if (b.dataset.act === "translate") { hideToolbar(); showTranslation(savedRange, text); }
    if (b.dataset.act === "hl") createHighlight(savedRange, { color: b.dataset.color, quote: savedText });
    if (b.dataset.act === "speak") speak(text, document.documentElement.lang);
    if (b.dataset.act === "copy") { navigator.clipboard.writeText(text); hideToolbar(); }
  });

  async function showTranslation(range, text) {
    if (!text) return;
    const rect = range ? range.getBoundingClientRect() : { left: innerWidth / 2, top: 80, width: 0, bottom: 80 };
    $bubble.innerHTML = `<div class="orig">${esc(text.slice(0, 400))}</div><div class="tr"><span class="spin"></span></div>`;
    place($bubble, rect);
    const single = text.split(/\s+/).length <= 3;
    const r = await translate(text, { dict: single });
    if (!r?.ok) {
      $bubble.querySelector(".tr").innerHTML = `<span class="err">Translation failed: ${esc(r?.error || "no response")}</span>`;
      return;
    }
    const dict = (r.dict || []).map((d) =>
      `<div><b>${esc(d.pos)}</b>${d.terms.map((t) => esc(t.word)).join(", ")}</div>`).join("");
    $bubble.innerHTML = `
      <div class="orig">${esc(text.slice(0, 400))}</div>
      <div class="tr">${esc(r.translation)}</div>
      ${dict ? `<div class="dict">${dict}</div>` : ""}
      <div class="meta">${esc(r.detected || "?")} → ${esc(settings.targetLang)} · ${esc(r.engine)}</div>
      <div class="row">
        <button data-act="speak-o">🔊 Original</button>
        <button data-act="speak-t">🔊 Translation</button>
        <button data-act="copy">📋 Copy</button>
        ${range ? `<button data-act="save">⭐ Highlight & save</button>` : ""}
        <button data-act="close">✕</button>
      </div>`;
    place($bubble, rect);
    $bubble.onclick = async (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.act === "speak-o") speak(text, r.detected);
      if (b.dataset.act === "speak-t") speak(r.translation, settings.targetLang);
      if (b.dataset.act === "copy") navigator.clipboard.writeText(r.translation);
      if (b.dataset.act === "save" && range) {
        await createHighlight(range, { translation: r.translation, quote: text });
        hideBubble();
      }
      if (b.dataset.act === "close") hideBubble();
    };
  }

  // Popover for an existing highlight: color, note, translation, delete.
  async function showHighlightMenu(id, mark) {
    hideToolbar();
    const h = (await loadHighlights()).find((x) => x.id === id);
    if (!h) return;
    $bubble.innerHTML = `
      <div class="tb" style="padding:0;margin-bottom:6px">
        ${Object.entries(COLORS).map(([k, c]) => `<button class="dot" data-color="${k}" style="background:${c}" title="${k}"></button>`).join("")}
        <span style="flex:1"></span>
        <button data-act="speak">🔊</button>
        <button data-act="copy">📋</button>
        <button data-act="delete" title="Remove highlight">🗑</button>
        <button data-act="close">✕</button>
      </div>
      <div class="tr">${esc(h.translation || "…")}</div>
      <textarea placeholder="Add a note…">${esc(h.note || "")}</textarea>
      <div class="meta">Saved ${new Date(h.createdAt).toLocaleString()}</div>`;
    place($bubble, mark.getBoundingClientRect());
    const ta = $bubble.querySelector("textarea");
    let t;
    ta.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => patchHighlight(id, { note: ta.value }), 400); });
    $bubble.onclick = async (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.color) patchHighlight(id, { color: b.dataset.color });
      if (b.dataset.act === "speak") speak(h.quote, h.sourceLang);
      if (b.dataset.act === "copy") navigator.clipboard.writeText(h.quote + (h.translation ? "\n— " + h.translation : ""));
      if (b.dataset.act === "delete") { unwrap(id); await deleteHighlight(id); hideBubble(); }
      if (b.dataset.act === "close") hideBubble();
    };
  }

  document.addEventListener("mousedown", (e) => {
    if (e.composedPath().includes(host)) return;
    hideToolbar();
    hideTip();
    savedRange = null;
    if (!$bubble.classList.contains("hidden")) hideBubble();
  }, true);

  document.addEventListener("mouseup", (e) => {
    if (e.composedPath().includes(host)) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const text = sel.toString().trim();
      if (!text || text.length > 5000) return;
      const range = sel.getRangeAt(0);
      if (range.commonAncestorContainer.parentElement?.closest?.("input,textarea,[contenteditable='true']")) return;
      if (IS_VIEWER && !anchorRoot(range.commonAncestorContainer)) return;
      savedRange = range.cloneRange();
      savedText = text;
      if (settings.selectionToolbar) showToolbar(range);
    }, 10);
  });

  document.addEventListener("click", (e) => {
    const mark = e.target.closest?.("mark.rt-hl");
    if (!mark) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    showHighlightMenu(mark.dataset.rtId, mark);
  });

  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { hideToolbar(); hideBubble(); } });

  // ---------- tap & hover: link page paragraphs with the side panel ----------
  // `getRect(id)` / `paragraphAt(target)` differ between web pages and the PDF viewer.
  const paraEl = (id) => paragraphs.find((x) => x.id === id)?.el;

  function showTip(rect, text, label) {
    if (!text || !$bubble.classList.contains("hidden") || !$tb.classList.contains("hidden")) return;
    $tip.innerHTML = `<span class="lbl">${esc(label || "")}</span>${esc(text)}`;
    mount();
    $tip.classList.remove("hidden", "light", "dark");
    $tip.classList.add(themeClass());
    const sx = window.scrollX, sy = window.scrollY;
    const w = $tip.offsetWidth, h = $tip.offsetHeight;
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    let left = Math.max(8, Math.min(rect.left, vw - w - 8));
    let top = rect.bottom + 8;                      // below the paragraph…
    if (top + h > vh - 8) top = rect.top - h - 8;   // …or above it
    if (top < 8) top = Math.max(8, vh - h - 8);     // tall paragraph: stick to bottom of viewport
    $tip.style.left = left + sx + "px";
    $tip.style.top = top + sy + "px";
  }
  const hideTip = () => $tip.classList.add("hidden");

  let hoverId = null;
  let hoverTimer = null;
  let hoverReq = 0;
  function setHoverOutline(id, on) {
    document.querySelectorAll(".rt-hover").forEach((el) => el.classList.remove("rt-hover"));
    if (on && id) paraEl(id)?.classList.add("rt-hover");
  }

  // Called by the web page (below) and by the PDF viewer (window.RT_CONTENT.hoverParagraph).
  function hoverParagraph(id, rectFn) {
    if (id === hoverId) return;
    hoverId = id;
    clearTimeout(hoverTimer);
    if (!id) { hideTip(); if (!IS_VIEWER) setHoverOutline(null, false); return; }
    hoverTimer = setTimeout(async () => {
      if (!IS_VIEWER) setHoverOutline(id, true);
      const req = ++hoverReq;
      const r = await send({ type: "rt-hover", id });
      if (req !== hoverReq || hoverId !== id) return;
      if (r?.translation) showTip(rectFn(), r.translation, "Translation");
    }, 140);
  }

  function tapParagraph(id) {
    send({ type: "rt-tap", id });
  }

  if (!IS_VIEWER) {
    document.addEventListener("mouseover", (e) => {
      if (!settings.hoverMode || !paragraphs.length || e.composedPath().includes(host)) return;
      const el = e.target.closest?.("[data-rt-pid]");
      const id = el?.dataset.rtPid || null;
      hoverParagraph(id, () => el.getBoundingClientRect());
    });
    document.addEventListener("click", (e) => {
      if (!paragraphs.length || e.composedPath().includes(host)) return;
      if (e.target.closest?.("mark.rt-hl")) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const el = e.target.closest?.("[data-rt-pid]");
      if (el) tapParagraph(el.dataset.rtPid);
    });
    window.addEventListener("scroll", () => { if (hoverId) hideTip(); }, { passive: true });
  }

  // Panel is hovering one of its items: outline the original on the page.
  function showSource(id, on) {
    if (IS_VIEWER) return window.RT_VIEWER?.hoverParagraph(id, on);
    setHoverOutline(id, on);
    if (!on) return;
    const el = paraEl(id);
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) {
      ignoreScrollUntil = Date.now() + 900;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  function currentSelectionRange() {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) return sel.getRangeAt(0);
    return savedRange;
  }

  async function scrollToHighlight(id, page) {
    if (IS_VIEWER && page && window.RT_VIEWER) await window.RT_VIEWER.ensurePage(page);
    let mark = document.querySelector(`mark.rt-hl[data-rt-id="${CSS.escape(id)}"]`);
    if (!mark) {
      const h = (await loadHighlights()).find((x) => x.id === id);
      if (h) {
        const root = IS_VIEWER ? document.querySelector(`[data-page-number="${h.page}"] .textLayer`) : document.body;
        if (root) paint(h, root);
        mark = document.querySelector(`mark.rt-hl[data-rt-id="${CSS.escape(id)}"]`);
      }
    }
    if (!mark) return false;
    mark.scrollIntoView({ behavior: "smooth", block: "center" });
    document.querySelectorAll(`mark.rt-hl[data-rt-id="${CSS.escape(id)}"]`).forEach(flash);
    return true;
  }

  async function highlightParagraph(id, translation) {
    if (IS_VIEWER) {
      const p = window.RT_VIEWER?.paragraph(id);
      if (!p) return false;
      await window.RT_VIEWER.ensurePage(p.page);
      const root = document.querySelector(`[data-page-number="${p.page}"] .textLayer`);
      if (!root) return false;
      const model = collectText(root);
      const pos = locate(model, { text: p.text });
      if (!pos) return false;
      const range = document.createRange();
      const startNode = model.nodes.find((n) => n.end > pos[0]);
      const endNode = [...model.nodes].reverse().find((n) => n.start < pos[1]);
      range.setStart(startNode.node, pos[0] - startNode.start);
      range.setEnd(endNode.node, pos[1] - endNode.start);
      return !!(await createHighlight(range, { translation, quote: p.text }));
    }
    const p = paragraphs.find((x) => x.id === id);
    if (!p) return false;
    const range = document.createRange();
    range.selectNodeContents(p.el);
    return !!(await createHighlight(range, { translation, quote: p.el.innerText }));
  }

  // ---------- message API (side panel / background) ----------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (IS_VIEWER ? msg.target !== myTabId : msg.target !== undefined) return;
    const reply = (p) => { Promise.resolve(p).then(sendResponse, (e) => sendResponse({ error: String(e) })); return true; };
    switch (msg.type) {
      case "rt-ping":
        sendResponse({ ok: true, isPdf: document.contentType === "application/pdf", key: pageKey() });
        return;
      case "rt-get-paragraphs":
        if (IS_VIEWER) return reply(window.RT_VIEWER.getParagraphs().then((r) => ({ ...r, isViewer: true })));
        if (document.contentType === "application/pdf") { sendResponse({ isPdf: true }); return; }
        sendResponse({
          ...extractParagraphs(msg.scope),
          title: document.title, url: location.href, key: pageKey(),
          lang: document.documentElement.lang || ""
        });
        return;
      case "rt-scroll-to":
        if (IS_VIEWER) return reply(window.RT_VIEWER.scrollToParagraph(msg.id));
        sendResponse(scrollToParagraph(msg.id));
        return;
      case "rt-hover-source":
        showSource(msg.id, msg.on);
        sendResponse(true);
        return;
      case "rt-scroll-to-hl":
        return reply(scrollToHighlight(msg.id, msg.page));
      case "rt-highlight-paragraph":
        return reply(highlightParagraph(msg.id, msg.translation));
      case "rt-highlight-selection": {
        const r = currentSelectionRange();
        if (r) createHighlight(r, { quote: window.getSelection()?.toString() || savedText });
        sendResponse(!!r);
        return;
      }
      case "rt-translate-selection": {
        const r = currentSelectionRange();
        const text = (r?.toString() || msg.text || "").trim();
        if (text) { hideToolbar(); showTranslation(r, text); }
        sendResponse(!!text);
        return;
      }
    }
  });

  // ---------- restore highlights ----------
  if (IS_VIEWER) {
    window.addEventListener("rt-page-text", (e) => restoreHighlights(e.detail.el, e.detail.page));
  } else {
    (async () => {
      let missing = await restoreHighlights(document.body);
      // Dynamic pages: retry a few times while content loads.
      for (const delay of [1200, 3000, 6000]) {
        if (!missing) break;
        await new Promise((r) => setTimeout(r, delay));
        missing = await restoreHighlights(document.body);
      }
    })();
  }

  // Jump requested from the library page.
  (async () => {
    const { "rt-pending-jump": jump } = await chrome.storage.local.get("rt-pending-jump");
    if (!jump || Date.now() - jump.at > 60000) return;
    for (let i = 0; i < 100 && !pageKey(); i++) await new Promise((r) => setTimeout(r, 300));
    if (jump.key !== pageKey()) return;
    await chrome.storage.local.remove("rt-pending-jump");
    for (let i = 0; i < 10; i++) {
      if (await scrollToHighlight(jump.id, jump.page)) break;
      await new Promise((r) => setTimeout(r, 600));
    }
  })();

  window.RT_CONTENT = { restoreHighlights, createHighlight, scrollToHighlight, hoverParagraph, tapParagraph, showTip, hideTip, settings };
})();
