import { LANGUAGES, langName, getSettings, saveSettings } from "../lib/languages.js";
import { translate, translateMany } from "../lib/translator.js";
import { sendToTab, ensureContentScript, isRestrictedUrl, looksLikePdf, isViewerUrl, viewerUrl } from "../lib/tabs.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fixedTabId = Number(new URLSearchParams(location.search).get("tabId")) || null;
const CONCURRENCY = 2;      // parallel batch requests
const BATCH_CHARS = 3500;   // characters per batch
const BATCH_ITEMS = 30;

let S = await getSettings();
let tab = null;
let loadToken = 0;
let page = { key: null, paras: [], detected: null, title: "", isViewer: false };
let scope = "main";
let hoverPanel = false;
let reloadTimer = null;

// ---------- settings / UI init ----------
function applyTheme() {
  if (S.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = S.theme;
  document.documentElement.style.setProperty("--fs", S.fontSize + "px");
  $("paras").classList.toggle("hide-orig", !S.showOriginal);
  $("toggleOrig").classList.toggle("on", S.showOriginal);
  $("toggleFollow").classList.toggle("on", S.followScroll);
  $("toggleHover").classList.toggle("on", !!S.hoverMode);
  $("toggleHover").textContent = S.hoverMode ? "Hover: on" : "Hover: off";
  $("toggleScope").textContent = scope === "main" ? "Main content" : "Whole page";
  $("toggleScope").classList.toggle("on", scope === "main");
}

function fillLangs() {
  const opts = LANGUAGES.map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join("");
  $("from").innerHTML = `<option value="auto">Auto-detect</option>` + opts;
  $("to").innerHTML = opts;
  $("from").value = S.sourceLang;
  $("to").value = S.targetLang;
  $("engine").value = S.engine;
  $("theme").value = S.theme;
  $("hlColor").value = S.highlightColor;
  $("selToolbar").checked = S.selectionToolbar;
  $("engineInfo").textContent = typeof self.Translator !== "undefined"
    ? "✓ This browser has the on-device Translator API (private, offline)."
    : "On-device translation isn't available in this browser (normal for Brave), so Google's free web endpoint is used. No API key needed.";
}

async function update(patch, { retranslate = false } = {}) {
  S = await saveSettings(patch);
  applyTheme();
  if (retranslate) retranslateAll();
}

$("from").onchange = (e) => update({ sourceLang: e.target.value }, { retranslate: true });
$("to").onchange = (e) => update({ targetLang: e.target.value }, { retranslate: true });
$("swap").onclick = () => {
  const from = S.sourceLang === "auto" ? page.detected || "auto" : S.sourceLang;
  if (from === "auto") return;
  $("from").value = S.targetLang;
  $("to").value = from;
  update({ sourceLang: S.targetLang, targetLang: from }, { retranslate: true });
};
$("engine").onchange = (e) => update({ engine: e.target.value }, { retranslate: true });
$("theme").onchange = (e) => update({ theme: e.target.value });
$("hlColor").onchange = (e) => update({ highlightColor: e.target.value });
$("selToolbar").onchange = (e) => update({ selectionToolbar: e.target.checked });
$("settingsBtn").onclick = () => $("settings").classList.toggle("hidden");
$("toggleOrig").onclick = () => update({ showOriginal: !S.showOriginal });
$("toggleFollow").onclick = () => update({ followScroll: !S.followScroll });
$("toggleHover").onclick = () => { update({ hoverMode: !S.hoverMode }); clearPanelHover(); };
$("toggleScope").onclick = () => { scope = scope === "main" ? "all" : "main"; applyTheme(); load(); };
$("fontDown").onclick = () => update({ fontSize: Math.max(11, S.fontSize - 1) });
$("fontUp").onclick = () => update({ fontSize: Math.min(26, S.fontSize + 1) });
$("reloadBtn").onclick = () => load();
$("exportBtn").onclick = () => exportBilingual();
$("openLibrary").onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL("library/library.html") });

document.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => {
  document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== "tab-" + b.dataset.tab));
}));

$("tab-page").addEventListener("mouseenter", () => (hoverPanel = true));
$("tab-page").addEventListener("mouseleave", () => (hoverPanel = false));

function speak(text, lang) {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  if (lang && lang !== "auto") u.lang = lang;
  speechSynthesis.speak(u);
}

// ---------- tab tracking ----------
async function getTab() {
  if (fixedTabId) return chrome.tabs.get(fixedTabId).catch(() => null);
  const win = await chrome.windows.getCurrent();
  const [t] = await chrome.tabs.query({ active: true, windowId: win.id });
  return t || null;
}

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  if (fixedTabId) return;
  const win = await chrome.windows.getCurrent();
  if (windowId === win.id && tabId !== tab?.id) load();
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId !== tab?.id) return;
  if (info.status === "complete" || info.url) {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(load, 400);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender.tab || sender.tab.id !== tab?.id) return;
  if (msg.type === "rt-visible") markCurrent(msg.id);
  if (msg.type === "rt-doc-changed") load();
  if (msg.type === "rt-tap") {
    // Tapped a paragraph on the page: highlight its translation here.
    markCurrent(msg.id, "force");
    pulse(msg.id);
  }
  if (msg.type === "rt-hover") {
    if (!S.hoverMode) return;
    showHovered(msg.id);
    translationFor(msg.id).then((translation) => sendResponse({ translation }));
    return true;
  }
});

function paraById(id) { return page.paras.find((p) => p.id === id); }

function pulse(id) {
  const el = paraById(id)?.el;
  if (!el) return;
  el.classList.remove("pulse");
  void el.offsetWidth;
  el.classList.add("pulse");
  setTimeout(() => el.classList.remove("pulse"), 1600);
}

// Page is hovering a paragraph: mark its translation here and bring it into view.
function showHovered(id) {
  $("paras").querySelectorAll(".para.hovered").forEach((x) => x.classList.remove("hovered"));
  const el = paraById(id)?.el;
  if (!el) return;
  el.classList.add("hovered");
  if (!hoverPanel) {
    const box = $("tab-page").getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.top < box.top + 40 || r.bottom > box.bottom) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

// Resolve a paragraph's translation, translating it now if needed.
async function translationFor(id) {
  const p = paraById(id);
  if (!p) return "";
  if (p.state === "idle" || p.state === "error") enqueue(p);
  for (let i = 0; i < 60 && p.state !== "done" && p.state !== "error"; i++) await new Promise((r) => setTimeout(r, 150));
  return p.tr || "";
}

// Hovering an item in the panel: outline the original on the page.
let panelHoverId = null;
function clearPanelHover() {
  if (panelHoverId && tab) sendToTab(tab, { type: "rt-hover-source", id: panelHoverId, on: false }).catch(() => {});
  panelHoverId = null;
  $("paras").querySelectorAll(".para.hovered").forEach((x) => x.classList.remove("hovered"));
}
$("paras").addEventListener("mouseover", (e) => {
  if (!S.hoverMode || !tab) return;
  const el = e.target.closest(".para");
  if (!el || el.dataset.id === panelHoverId) return;
  clearPanelHover();
  panelHoverId = el.dataset.id;
  el.classList.add("hovered");
  sendToTab(tab, { type: "rt-hover-source", id: panelHoverId, on: true }).catch(() => {});
});
$("paras").addEventListener("mouseleave", () => { if (S.hoverMode) clearPanelHover(); });

// ---------- loading ----------
function notice(html) {
  $("notice").innerHTML = html;
  $("notice").classList.toggle("hidden", !html);
}

function setProgress(done, total) {
  const show = total > 0 && done < total;
  $("progress").classList.toggle("hidden", !show);
  $("progress").firstElementChild.style.width = total ? (100 * done) / total + "%" : 0;
}

async function load() {
  const token = ++loadToken;
  tab = await getTab();
  page = { key: null, paras: [], detected: null, title: "", isViewer: false };
  $("paras").innerHTML = "";
  resetFind();
  notice("");
  setProgress(0, 0);
  observer.disconnect();
  if (!tab) return;
  $("pageTitle").textContent = tab.title || tab.url;
  $("pageMeta").textContent = "Reading page…";

  if (isRestrictedUrl(tab.url)) {
    $("pageMeta").textContent = "";
    notice("This is a browser page, which extensions can't read. Open a website or a PDF, or use the <b>✍ Text</b> tab.<br><button class='primary' id='openPdfPicker'>Open a local PDF…</button>");
    $("openPdfPicker").onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL("viewer/viewer.html") });
    renderHighlights();
    return;
  }

  let res;
  try {
    await ensureContentScript(tab);
    if (isViewerUrl(tab.url)) $("pageMeta").textContent = "Extracting text from PDF…";
    res = await sendToTab(tab, { type: "rt-get-paragraphs", scope });
  } catch (e) {
    res = { error: String(e.message || e) };
  }
  if (token !== loadToken) return;

  if (res?.isPdf || (res?.error && looksLikePdf(tab.url))) {
    $("pageMeta").textContent = "";
    notice(`This is a PDF. Open it in the Side Reader viewer to translate and highlight it.<br>
      <button class="primary" id="openViewer">Open in Side Reader</button>`);
    $("openViewer").onclick = () => chrome.tabs.update(tab.id, { url: viewerUrl(tab.url) });
    return;
  }
  if (!res || res.error) {
    $("pageMeta").textContent = "";
    const fileHint = tab.url.startsWith("file:")
      ? "<br>For local files, enable <b>Allow access to file URLs</b> for this extension in <code>brave://extensions</code>."
      : "";
    notice(`Couldn't read this page. Try reloading it.${fileHint}<br><span class="small muted">${esc(res?.error || "")}</span>`);
    return;
  }
  if (res.needsFile) {
    $("pageMeta").textContent = "";
    notice("Open a PDF in the viewer tab (button at the top, or drag & drop a file).");
    return;
  }

  page.key = res.key;
  page.paras = res.paragraphs.map((p) => ({ ...p, tr: null, state: "idle" }));
  page.title = res.title || tab.title;
  page.isViewer = !!res.isViewer;
  page.htmlLang = res.lang;
  $("pageTitle").textContent = page.title;
  renderParas();
  updateMeta();
  renderHighlights();
}

function updateMeta() {
  const n = page.paras.length;
  const done = page.paras.filter((p) => p.state === "done").length;
  const det = page.detected ? `${langName(page.detected)} → ${langName(S.targetLang)}` : `→ ${langName(S.targetLang)}`;
  $("pageMeta").textContent = n ? `${n} paragraphs · ${det}${done < n ? ` · ${done}/${n} translated` : ""}` : "";
  if (!n) notice("No readable text found on this page. Try <b>Whole page</b>, or select text and use the bubble translator.");
  else if (page.detected && page.detected.split("-")[0] === S.targetLang.split("-")[0] && S.sourceLang === "auto") {
    notice(`This page already looks like it's in ${esc(langName(S.targetLang))}. Pick another target language at the top if you want.`);
  }
}

// ---------- rendering & lazy translation ----------
const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const p = page.paras[Number(e.target.dataset.idx)];
    if (p && p.state === "idle") enqueue(p);
  }
}, { root: $("tab-page"), rootMargin: "800px 0px" });

function renderParas() {
  const frag = document.createDocumentFragment();
  let lastPage = null;
  page.paras.forEach((p, i) => {
    if (page.isViewer && p.page !== lastPage) {
      lastPage = p.page;
      const pb = document.createElement("div");
      pb.className = "pagebreak";
      pb.textContent = "Page " + p.page;
      frag.append(pb);
    }
    const el = document.createElement("div");
    el.className = "para " + (p.tag || "");
    el.dataset.idx = i;
    el.dataset.id = p.id;
    el.innerHTML = `<div class="o"></div><div class="t pending">…</div>
      <div class="acts">
        <button data-act="speak" title="Read translation aloud">🔊</button>
        <button data-act="hl" title="Highlight this paragraph on the page">⭐</button>
        <button data-act="copy" title="Copy translation">📋</button>
      </div>`;
    el.querySelector(".o").textContent = p.text;
    p.el = el;
    frag.append(el);
    observer.observe(el);
  });
  $("paras").append(frag);
}

$("paras").addEventListener("click", async (e) => {
  const el = e.target.closest(".para");
  if (!el) return;
  const p = page.paras[Number(el.dataset.idx)];
  const act = e.target.closest("button")?.dataset.act;
  if (act === "speak") return speak(p.tr || p.text, p.tr ? S.targetLang : page.detected);
  if (act === "copy") return navigator.clipboard.writeText(p.tr || p.text);
  if (act === "hl") {
    const ok = await sendToTab(tab, { type: "rt-highlight-paragraph", id: p.id, translation: p.tr || "" }).catch(() => false);
    if (!ok) flashMsg("Couldn't highlight that paragraph on the page.");
    return;
  }
  if (window.getSelection()?.toString()) return; // user is selecting text in the panel
  markCurrent(p.id, false);
  sendToTab(tab, { type: "rt-scroll-to", id: p.id }).catch(() => {});
});

function markCurrent(id, scroll = true) {
  const cur = $("paras").querySelector(".para.current");
  cur?.classList.remove("current");
  const el = $("paras").querySelector(`.para[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  el.classList.add("current");
  if (scroll === "force") el.scrollIntoView({ block: "center", behavior: "smooth" });
  else if (scroll && S.followScroll && !hoverPanel) el.scrollIntoView({ block: "start", behavior: "smooth" });
}

let queue = [];
let running = 0;
function enqueue(p) {
  p.state = "queued";
  queue.push(p);
  pump();
}
function pump() {
  const token = loadToken;
  while (running < CONCURRENCY && queue.length) {
    // take a batch of queued paragraphs
    const batch = [];
    let size = 0;
    while (queue.length && batch.length < BATCH_ITEMS) {
      const p = queue[0];
      if (p.state !== "queued") { queue.shift(); continue; }
      if (batch.length && size + p.text.length > BATCH_CHARS) break;
      queue.shift();
      p.state = "working";
      batch.push(p);
      size += p.text.length;
    }
    if (!batch.length) break;
    running++;
    translateMany(batch.map((p) => p.text), { to: S.targetLang, from: S.sourceLang, engine: S.engine })
      .then((results) => {
        if (token !== loadToken) return;
        batch.forEach((p, i) => {
          const r = results[i];
          const t = p.el.querySelector(".t");
          if (!r || r.error) {
            p.state = "error";
            t.className = "t err";
            t.textContent = "⚠ " + (r?.error || "failed") + " — click ↻ to retry";
            return;
          }
          p.tr = r.translation;
          p.state = "done";
          if (!page.detected && r.detected && r.detected !== "auto") page.detected = r.detected;
          t.className = "t";
          t.textContent = r.translation;
        });
      })
      .finally(() => {
        running--;
        if (token === loadToken) {
          const done = page.paras.filter((x) => x.state === "done" || x.state === "error").length;
          setProgress(done, waitingAll ? page.paras.length : 0);
          updateMeta();
          if (find.q) scheduleFind();
          pump();
        }
      });
  }
}

function retranslateAll() {
  queue = [];
  page.detected = null;
  notice("");
  for (const p of page.paras) {
    p.state = "idle";
    p.tr = null;
    const t = p.el.querySelector(".t");
    t.className = "t pending";
    t.textContent = "…";
    observer.unobserve(p.el);
    observer.observe(p.el);
  }
  updateMeta();
  if (find.q) { runFind(); ensureAllTranslated(); }
}

let waitingAll = false;
async function translateEverything() {
  waitingAll = true;
  for (const p of page.paras) if (p.state === "idle" || p.state === "error") enqueue(p);
  while (page.paras.some((p) => p.state === "queued" || p.state === "working")) {
    await new Promise((r) => setTimeout(r, 250));
  }
  waitingAll = false;
  setProgress(0, 0);
}

// ---------- search (in translation / original / both) ----------
// Pages translate lazily, so a search first translates the rest of the document in the
// background and highlights matches as batches come in.
const find = { q: "", scope: "t", matches: [], idx: -1, filter: false, timer: null, translating: false };

// Case- and accent-insensitive folding with a map back to original string offsets.
function fold(str) {
  const out = [];
  const map = [];
  let pos = 0;
  for (const ch of str) {
    const f = ch.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    for (const c of f) { out.push(c); map.push(pos); }
    pos += ch.length;
  }
  map.push(pos);
  return { s: out.join(""), map };
}

function findIn(text, qf) {
  if (!text || !qf) return [];
  const f = fold(text);
  const hits = [];
  let i = f.s.indexOf(qf);
  while (i !== -1) {
    hits.push([f.map[i], f.map[i + qf.length] ?? text.length]);
    i = f.s.indexOf(qf, i + qf.length);
  }
  return hits;
}

function markHtml(text, hits, startIdx) {
  let html = "", last = 0;
  hits.forEach(([a, b], k) => {
    html += esc(text.slice(last, a)) + `<mark class="find" data-m="${startIdx + k}">${esc(text.slice(a, b))}</mark>`;
    last = b;
  });
  return html + esc(text.slice(last));
}

function paintPara(p, tHits, oHits, base) {
  const t = p.el.querySelector(".t");
  const o = p.el.querySelector(".o");
  if (p.state === "done") {
    if (tHits.length) { t.innerHTML = markHtml(p.tr, tHits, base); p._tMarked = true; }
    else if (p._tMarked) { t.textContent = p.tr; p._tMarked = false; }
  }
  if (oHits.length) { o.innerHTML = markHtml(p.text, oHits, base + tHits.length); p._oMarked = true; }
  else if (p._oMarked) { o.textContent = p.text; p._oMarked = false; }
  p.el.classList.toggle("match", tHits.length + oHits.length > 0);
  p.el.classList.toggle("omatch", oHits.length > 0);
}

function runFind({ keepPosition = false } = {}) {
  const prevKey = keepPosition && find.matches[find.idx] ? find.matches[find.idx].key : null;
  const qf = fold(find.q.trim()).s;
  find.matches = [];
  for (const p of page.paras) {
    const tHits = qf && find.scope !== "o" && p.state === "done" ? findIn(p.tr, qf) : [];
    const oHits = qf && find.scope !== "t" ? findIn(p.text, qf) : [];
    const base = find.matches.length;
    paintPara(p, tHits, oHits, base);
    tHits.forEach((h, k) => find.matches.push({ p, key: `${p.id}:t:${k}` }));
    oHits.forEach((h, k) => find.matches.push({ p, key: `${p.id}:o:${k}` }));
  }
  $("paras").classList.toggle("filtering", !!qf && find.filter);
  if (!find.matches.length) find.idx = -1;
  else if (prevKey) find.idx = Math.max(0, find.matches.findIndex((m) => m.key === prevKey));
  else find.idx = Math.min(Math.max(find.idx, 0), find.matches.length - 1);
  highlightCurrent(false);
  updateFindStatus();
}

function scheduleFind() {
  clearTimeout(find.timer);
  find.timer = setTimeout(() => runFind({ keepPosition: true }), 250);
}

function updateFindStatus() {
  const n = find.matches.length;
  $("findCount").textContent = find.q.trim() ? (n ? `${find.idx + 1}/${n}` : "0/0") : "";
  const total = page.paras.length;
  const done = page.paras.filter((p) => p.state === "done" || p.state === "error").length;
  const pending = find.q.trim() && find.scope !== "o" && done < total;
  $("findStatus").classList.toggle("hidden", !pending && !(find.q.trim() && !n));
  $("findStatus").textContent = pending
    ? `Translating the whole document so it can be searched… ${done}/${total} paragraphs${n ? ` · ${n} match${n > 1 ? "es" : ""} so far` : ""}`
    : find.q.trim() && !n ? "No matches." : "";
}

function highlightCurrent(scrollPage) {
  $("paras").querySelectorAll("mark.find.cur").forEach((m) => m.classList.remove("cur"));
  const m = find.matches[find.idx];
  if (!m) return;
  const el = $("paras").querySelector(`mark.find[data-m="${find.idx}"]`);
  if (!el) return;
  el.classList.add("cur");
  const box = $("tab-page").getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (scrollPage !== false || r.top < box.top + 60 || r.bottom > box.bottom - 20) el.scrollIntoView({ block: "center", behavior: "smooth" });
  if (scrollPage) {
    markCurrent(m.p.id, false);
    sendToTab(tab, { type: "rt-scroll-to", id: m.p.id }).catch(() => {});
  }
}

function step(dir) {
  if (!find.matches.length) return;
  find.idx = (find.idx + dir + find.matches.length) % find.matches.length;
  highlightCurrent(true);
  updateFindStatus();
}

async function ensureAllTranslated() {
  if (find.translating || find.scope === "o") return;
  if (page.paras.every((p) => p.state === "done" || p.state === "error")) return;
  find.translating = true;
  const token = loadToken;
  await translateEverything();
  if (token === loadToken) { find.translating = false; runFind({ keepPosition: true }); }
  else find.translating = false;
}

function resetFind() {
  clearTimeout(find.timer);
  find.q = "";
  find.matches = [];
  find.idx = -1;
  $("findInput").value = "";
  $("paras").classList.remove("filtering");
  updateFindStatus();
}

$("findInput").addEventListener("input", () => {
  find.q = $("findInput").value;
  find.idx = 0;
  clearTimeout(find.timer);
  find.timer = setTimeout(() => {
    runFind();
    if (find.q.trim()) { highlightCurrent(false); ensureAllTranslated(); }
  }, 200);
});
$("findInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  if (e.key === "Escape") { resetFind(); runFind(); }
});
$("findScope").onchange = (e) => {
  find.scope = e.target.value;
  $("findInput").placeholder = { t: "Search in translation…", o: "Search in original…", both: "Search in both…" }[find.scope] + " (Ctrl+F)";
  runFind();
  if (find.q.trim()) ensureAllTranslated();
};
$("findNext").onclick = () => step(1);
$("findPrev").onclick = () => step(-1);
$("findFilter").onclick = () => {
  find.filter = !find.filter;
  $("findFilter").classList.toggle("on", find.filter);
  runFind({ keepPosition: true });
};
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    document.querySelector('.tabs button[data-tab="page"]').click();
    $("findInput").focus();
    $("findInput").select();
  }
});

async function exportBilingual() {
  if (!page.paras.length) return;
  flashMsg("Translating the whole document for export…");
  await translateEverything();
  const lines = [`# ${page.title}`, "", `Source: ${tab.url}`, `Translated to ${langName(S.targetLang)} on ${new Date().toLocaleString()}`, ""];
  let lastPage = null;
  for (const p of page.paras) {
    if (page.isViewer && p.page !== lastPage) { lastPage = p.page; lines.push(`## Page ${p.page}`, ""); }
    lines.push("> " + p.text.replace(/\n/g, "\n> "), "", p.tr || "", "");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = (page.title || "translation").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80) + `.${S.targetLang}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  notice("");
}

function flashMsg(text) {
  notice(esc(text));
  clearTimeout(flashMsg.t);
  flashMsg.t = setTimeout(() => notice(""), 3500);
}

// ---------- highlights tab ----------
const COLORS = ["yellow", "green", "blue", "pink", "orange"];
const storeKey = () => "hl:" + page.key;

async function readHighlights() {
  if (!page.key) return null;
  return (await chrome.storage.local.get(storeKey()))[storeKey()] || null;
}

async function writeItems(mutator) {
  const data = await readHighlights();
  if (!data) return;
  data.items = mutator(data.items);
  data.updatedAt = Date.now();
  if (data.items.length) await chrome.storage.local.set({ [storeKey()]: data });
  else await chrome.storage.local.remove(storeKey());
}

async function renderHighlights() {
  const data = await readHighlights();
  const items = (data?.items || []).slice().sort((a, b) => (a.page || 0) - (b.page || 0) || (a.start || 0) - (b.start || 0));
  $("hlCount").textContent = items.length || "";
  const q = $("hlSearch").value.trim().toLowerCase();
  const shown = items.filter((h) => !q || [h.quote, h.translation, h.note].join(" ").toLowerCase().includes(q));
  if (!shown.length) {
    $("hlList").innerHTML = `<div class="empty">${items.length ? "No matches." :
      "No highlights on this page yet.<br><br>Select text on the page and pick a color, or hover a paragraph here and click ⭐."}</div>`;
    return;
  }
  // Keep focus on a note being edited.
  const active = document.activeElement?.closest?.(".hl")?.dataset.id;
  if (active) return;
  $("hlList").innerHTML = shown.map((h) => `
    <div class="hl" data-id="${h.id}" data-color="${h.color}">
      <div class="q" title="Show on page">${esc(h.quote)}</div>
      ${h.translation ? `<div class="tr">${esc(h.translation)}</div>` : ""}
      <textarea placeholder="Note…">${esc(h.note || "")}</textarea>
      <div class="row">
        ${COLORS.map((c) => `<button class="dot ${c === h.color ? "sel" : ""}" data-color="${c}" data-set="${c}" title="${c}"></button>`).join("")}
        <span class="spacer"></span>
        ${h.page ? `p.${h.page} · ` : ""}${new Date(h.createdAt).toLocaleDateString()}
        <button data-act="speak" title="Read aloud">🔊</button>
        <button data-act="copy" title="Copy">📋</button>
        <button data-act="del" title="Delete">🗑</button>
      </div>
    </div>`).join("");
}

$("hlSearch").oninput = () => renderHighlights();
$("hlList").addEventListener("click", async (e) => {
  const card = e.target.closest(".hl");
  if (!card) return;
  const id = card.dataset.id;
  const data = await readHighlights();
  const h = data?.items.find((x) => x.id === id);
  if (!h) return;
  const b = e.target.closest("button");
  if (e.target.closest(".q")) return sendToTab(tab, { type: "rt-scroll-to-hl", id, page: h.page }).catch(() => {});
  if (!b) return;
  if (b.dataset.set) return writeItems((items) => items.map((x) => (x.id === id ? { ...x, color: b.dataset.set } : x)));
  if (b.dataset.act === "speak") return speak(h.quote, h.sourceLang);
  if (b.dataset.act === "copy") return navigator.clipboard.writeText(h.quote + (h.translation ? "\n— " + h.translation : ""));
  if (b.dataset.act === "del") return writeItems((items) => items.filter((x) => x.id !== id));
});
$("hlList").addEventListener("input", (e) => {
  if (e.target.tagName !== "TEXTAREA") return;
  const id = e.target.closest(".hl").dataset.id;
  clearTimeout(e.target._t);
  e.target._t = setTimeout(() => writeItems((items) => items.map((x) => (x.id === id ? { ...x, note: e.target.value } : x))), 400);
});
$("hlList").addEventListener("focusout", () => setTimeout(renderHighlights, 50));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && page.key && changes[storeKey()]) renderHighlights();
  if (area === "sync" && changes.settings) {
    const prev = S;
    S = { ...S, ...changes.settings.newValue };
    applyTheme();
    $("from").value = S.sourceLang;
    $("to").value = S.targetLang;
    if (prev.targetLang !== S.targetLang || prev.sourceLang !== S.sourceLang || prev.engine !== S.engine) {
      if (page.paras.some((p) => p.state !== "idle")) retranslateAll();
    }
  }
});

// ---------- free text tab ----------
let lastText = null;
async function translateText() {
  const text = $("srcText").value.trim();
  if (!text) return;
  $("textOut").textContent = "…";
  $("textDict").innerHTML = "";
  try {
    const r = await translate(text, { to: S.targetLang, from: S.sourceLang, engine: S.engine, dict: text.split(/\s+/).length <= 3 });
    lastText = r;
    $("textOut").textContent = r.translation;
    $("textMeta").textContent = `${langName(r.detected)} → ${langName(S.targetLang)} · ${r.engine}`;
    $("textDict").innerHTML = (r.dict || []).map((d) => `<div><b>${esc(d.pos)}</b>${d.terms.map((t) => esc(t.word)).join(", ")}</div>`).join("");
  } catch (e) {
    $("textOut").textContent = "⚠ " + (e.message || e);
  }
}
$("translateText").onclick = translateText;
$("srcText").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) translateText(); });
$("speakSrc").onclick = () => speak($("srcText").value, lastText?.detected || S.sourceLang);
$("speakOut").onclick = () => lastText && speak(lastText.translation, S.targetLang);
$("copyOut").onclick = () => lastText && navigator.clipboard.writeText(lastText.translation);

// ---------- go ----------
fillLangs();
applyTheme();
load();
