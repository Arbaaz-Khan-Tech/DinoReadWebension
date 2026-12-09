import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

const $ = (id) => document.getElementById(id);
const container = $("viewerContainer");
const pagesEl = $("pages");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let pdf = null;
let scale = 1.25;
let pages = [];          // { num, el, dims: {w,h} at scale 1, state: 'idle'|'rendering'|'done', promise }
let paraCache = null;    // Promise<{paragraphs, ...}>
let paraById = new Map();
let docReady = null;     // Promise resolved when a document is open
let resolveDocReady;
let windowId = null;
let ignoreScrollUntil = 0;

chrome.windows.getCurrent().then((w) => (windowId = w.id));
const resetDocReady = () => (docReady = new Promise((r) => (resolveDocReady = r)));
resetDocReady();

// ---------- open ----------
function keyForUrl(url) {
  try { const u = new URL(url); u.hash = ""; return "pdf:" + u.href; } catch { return "pdf:" + url; }
}

function fileNameFromUrl(url) {
  try { return decodeURIComponent(new URL(url).pathname.split("/").pop()) || url; } catch { return url; }
}

function showError(html) {
  $("error").innerHTML = html;
  $("error").classList.remove("hidden");
}

async function openDoc(source, { key, title, sourceUrl }) {
  $("error").classList.add("hidden");
  $("drop").classList.add("hidden");
  pagesEl.innerHTML = "";
  pages = [];
  paraCache = null;
  paraById = new Map();
  if (pdf) { pdf.destroy(); pdf = null; }
  resetDocReady();

  window.RT_PAGE_KEY = key;
  window.RT_SOURCE_URL = sourceUrl;
  window.RT_PAGE_TITLE = title;
  $("docTitle").textContent = title;
  document.title = title + " — Side Reader";
  $("download").href = sourceUrl?.startsWith("http") || sourceUrl?.startsWith("file:") ? sourceUrl : "#";
  $("download").classList.toggle("hidden", !$("download").href.match(/^(https?|file):/));

  try {
    pdf = await pdfjsLib.getDocument({ ...source, isEvalSupported: false }).promise;
  } catch (e) {
    const isFile = sourceUrl?.startsWith("file:");
    showError(`<b>Couldn't open this PDF.</b><br><span class="muted small">${esc(e.message || e)}</span><br><br>` +
      (isFile ? `For local files, turn on <b>Allow access to file URLs</b> for <i>Side Reader Translate</i> in <code>brave://extensions</code>, then reload. Or ` : "You can ") +
      `<button class="primary" id="pickErr">choose the file</button> manually.`);
    $("pickErr").onclick = () => $("fileInput").click();
    return;
  }

  const meta = await pdf.getMetadata().catch(() => null);
  const metaTitle = meta?.info?.Title?.trim();
  if (metaTitle && metaTitle.length > 3) {
    window.RT_PAGE_TITLE = `${metaTitle} (${title})`;
    $("docTitle").textContent = metaTitle;
    document.title = metaTitle + " — Side Reader";
  }

  const first = await pdf.getPage(1);
  const vp1 = first.getViewport({ scale: 1 });
  scale = Math.min(1.8, Math.max(0.5, (container.clientWidth - 48) / vp1.width));
  $("pageCount").textContent = pdf.numPages;

  for (let n = 1; n <= pdf.numPages; n++) {
    const el = document.createElement("div");
    el.className = "page";
    el.dataset.pageNumber = n;
    el.innerHTML = `<div class="loading">Page ${n}</div>`;
    const p = { num: n, el, dims: { w: vp1.width, h: vp1.height }, state: "idle", promise: null };
    sizePage(p);
    pages.push(p);
    pagesEl.append(el);
    renderObserver.observe(el);
  }
  updateZoomLabel();
  resolveDocReady();
  chrome.runtime.sendMessage({ type: "rt-doc-changed" }).catch(() => {});

}

function sizePage(p) {
  p.el.style.width = Math.floor(p.dims.w * scale) + "px";
  p.el.style.height = Math.floor(p.dims.h * scale) + "px";
  p.el.style.setProperty("--total-scale-factor", scale);
  p.el.style.setProperty("--scale-factor", scale);
}

// ---------- render ----------
const renderObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) renderPage(Number(e.target.dataset.pageNumber));
}, { root: container, rootMargin: "1500px 0px" });

function renderPage(n) {
  const p = pages[n - 1];
  if (!p) return Promise.resolve();
  if (p.state !== "idle") return p.promise;
  p.state = "rendering";
  const renderScale = scale;
  p.promise = (async () => {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    p.dims = { w: base.width, h: base.height };
    sizePage(p);
    const vp = page.getViewport({ scale: renderScale });
    const ratio = window.devicePixelRatio || 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width * ratio);
    canvas.height = Math.floor(vp.height * ratio);
    await page.render({
      canvas,
      canvasContext: canvas.getContext("2d"),
      viewport: vp,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined
    }).promise;
    if (renderScale !== scale) { p.state = "idle"; return renderPage(n); }

    const textDiv = document.createElement("div");
    textDiv.className = "textLayer";
    const tl = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
      container: textDiv,
      viewport: vp
    });
    await tl.render();
    const end = document.createElement("div");
    end.className = "endOfContent";
    textDiv.append(end);

    p.el.innerHTML = "";
    p.el.append(canvas, textDiv);
    p.state = "done";
    window.dispatchEvent(new CustomEvent("rt-page-text", { detail: { page: n, el: textDiv } }));
  })().catch((e) => {
    p.state = "idle";
    console.warn("render failed", n, e);
  });
  return p.promise;
}

// Better text selection behaviour (same trick as the PDF.js viewer).
document.addEventListener("mousedown", (e) => {
  const tl = e.target.closest?.(".textLayer");
  if (tl) tl.classList.add("selecting");
});
document.addEventListener("mouseup", () => document.querySelectorAll(".textLayer.selecting").forEach((t) => t.classList.remove("selecting")));

// ---------- zoom ----------
function updateZoomLabel() { $("zoomVal").textContent = Math.round(scale * 100) + "%"; }

function setScale(next) {
  next = Math.min(4, Math.max(0.3, next));
  if (!pdf || Math.abs(next - scale) < 0.001) return;
  const frac = container.scrollTop / (container.scrollHeight || 1);
  scale = next;
  for (const p of pages) {
    sizePage(p);
    if (p.state === "done") {
      p.state = "idle";
      p.el.innerHTML = `<div class="loading">Page ${p.num}</div>`;
    }
  }
  container.scrollTop = frac * container.scrollHeight;
  updateZoomLabel();
  renderObserver.disconnect();
  for (const p of pages) renderObserver.observe(p.el);
}

$("zoomIn").onclick = () => setScale(scale * 1.15);
$("zoomOut").onclick = () => setScale(scale / 1.15);
$("zoomFit").onclick = () => pages[0] && setScale((container.clientWidth - 48) / pages[0].dims.w);
container.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setScale(scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
}, { passive: false });

// ---------- paging ----------
function currentPage() {
  const top = container.scrollTop + 80;
  let cur = pages[0];
  for (const p of pages) { if (p.el.offsetTop <= top) cur = p; else break; }
  return cur;
}
function goToPage(n) {
  const p = pages[Math.min(pages.length, Math.max(1, n)) - 1];
  if (p) container.scrollTop = p.el.offsetTop - 10;
}
$("prev").onclick = () => goToPage((currentPage()?.num || 1) - 1);
$("next").onclick = () => goToPage((currentPage()?.num || 1) + 1);
$("pageNum").onchange = (e) => goToPage(parseInt(e.target.value, 10) || 1);
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input,textarea")) return;
  if (e.key === "PageDown" || (e.key === "ArrowRight" && !e.altKey)) { e.preventDefault(); $("next").click(); }
  if (e.key === "PageUp" || (e.key === "ArrowLeft" && !e.altKey)) { e.preventDefault(); $("prev").click(); }
  if ((e.ctrlKey || e.metaKey) && (e.key === "=" || e.key === "+")) { e.preventDefault(); $("zoomIn").click(); }
  if ((e.ctrlKey || e.metaKey) && e.key === "-") { e.preventDefault(); $("zoomOut").click(); }
});

let scrollT = null;
container.addEventListener("scroll", () => {
  clearTimeout(scrollT);
  scrollT = setTimeout(() => {
    const cur = currentPage();
    if (cur) $("pageNum").value = cur.num;
    reportVisible();
  }, 120);
}, { passive: true });

// ---------- paragraphs for the side panel ----------
async function extractParagraphs() {
  const out = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const lines = [];
    let cur = null;
    for (const it of tc.items) {
      if (!("str" in it)) continue;
      const [, , c, d, x, y] = it.transform;
      const h = it.height || Math.hypot(c, d) || 10;
      if (!cur || Math.abs(y - cur.y) > Math.max(2, h * 0.6) || x < cur.xEnd - h * 4) {
        if (cur && cur.text.trim()) lines.push(cur);
        cur = { text: "", x, y, h, xEnd: x };
      } else if (cur.text && !/\s$/.test(cur.text) && it.str && !/^\s/.test(it.str) && x - cur.xEnd > h * 0.12) {
        cur.text += " ";
      }
      cur.text += it.str;
      cur.h = Math.max(cur.h, h);
      cur.xEnd = x + (it.width || 0);
      if (it.hasEOL) { if (cur.text.trim()) lines.push(cur); cur = null; }
    }
    if (cur && cur.text.trim()) lines.push(cur);
    if (!lines.length) continue;

    const hs = lines.map((l) => l.h).sort((a, b) => a - b);
    const bodyH = hs[Math.floor(hs.length / 2)];
    let para = null;
    let idx = 0;
    const flush = () => {
      if (!para) return;
      const text = para.text.replace(/\s+/g, " ").trim();
      if (text && /\p{L}/u.test(text)) {
        const id = `p${n}_${idx++}`;
        const item = { id, page: n, text, tag: para.h > bodyH * 1.25 && text.length < 200 ? "h2" : "", top: para.top, bottom: para.bottom };
        out.push(item);
        paraById.set(id, item);
      }
      para = null;
    };
    lines.forEach((line, i) => {
      const prev = lines[i - 1];
      const [, topY] = vp1.convertToViewportPoint(line.x, line.y + line.h);
      const [, botY] = vp1.convertToViewportPoint(line.x, line.y);
      let brk = !para;
      if (prev && para) {
        const gap = prev.y - line.y;
        if (gap < -2 || gap > Math.max(prev.h, line.h) * 1.75) brk = true;
        if (Math.abs(line.h - prev.h) > Math.max(1.5, bodyH * 0.2)) brk = true;
        if (/[.!?:。！？]["”')\]]?$/.test(prev.text.trim()) && prev.xEnd - prev.x < para.maxW * 0.7) brk = true;
      }
      if (brk) {
        flush();
        para = { text: line.text, h: line.h, top: Math.min(topY, botY), bottom: Math.max(topY, botY), maxW: line.xEnd - line.x };
      } else {
        para.text = /[\p{L}]-$/u.test(para.text.trimEnd()) ? para.text.trimEnd().slice(0, -1) + line.text.trimStart() : para.text.trimEnd() + " " + line.text.trimStart();
        para.bottom = Math.max(para.bottom, topY, botY);
        para.maxW = Math.max(para.maxW, line.xEnd - line.x);
      }
    });
    flush();
  }
  return out;
}

function reportVisible() {
  if (!paraCache || Date.now() < ignoreScrollUntil) return;
  const cur = currentPage();
  if (!cur) return;
  const offset = (container.scrollTop + 80 - cur.el.offsetTop) / scale;
  let best = null;
  for (const p of paraById.values()) {
    if (p.page !== cur.num) continue;
    if (!best || p.top <= offset) best = p;
    if (p.top > offset) break;
  }
  if (best && best.id !== reportVisible.last) {
    reportVisible.last = best.id;
    chrome.runtime.sendMessage({ type: "rt-visible", id: best.id }).catch(() => {});
  }
}

function flashArea(p) {
  const pg = pages[p.page - 1];
  const m = document.createElement("div");
  m.className = "rt-flash";
  m.style.cssText = `position:absolute;left:4px;right:4px;top:${p.top * scale - 4}px;height:${(p.bottom - p.top) * scale + 8}px;
    background:rgba(59,108,246,.12);border-radius:6px;pointer-events:none;z-index:3;transition:opacity .6s`;
  pg.el.append(m);
  setTimeout(() => (m.style.opacity = 0), 1400);
  setTimeout(() => m.remove(), 2100);
}

// ---------- tap & hover (paragraph boxes on the PDF) ----------
function paragraphAt(pageEl, clientY) {
  const n = Number(pageEl.dataset.pageNumber);
  const y = (clientY - pageEl.getBoundingClientRect().top) / scale;
  let best = null;
  for (const p of paraById.values()) {
    if (p.page !== n) continue;
    if (y >= p.top - 4 && y <= p.bottom + 4) return p;
    if (p.top <= y) best = p;   // between lines: take the paragraph just above
  }
  return best && y - best.bottom < 12 ? best : null;
}

function paraRect(p) {
  const r = pages[p.page - 1].el.getBoundingClientRect();
  return { left: r.left + 24, right: r.right - 24, width: r.width - 48,
    top: r.top + p.top * scale - 4, bottom: r.top + p.bottom * scale + 4 };
}

let hoverBox = null;
function outline(p) {
  hoverBox?.remove();
  hoverBox = null;
  if (!p) return;
  hoverBox = document.createElement("div");
  hoverBox.style.cssText = `position:absolute;left:6px;right:6px;top:${p.top * scale - 4}px;height:${(p.bottom - p.top) * scale + 8}px;
    outline:2px solid rgba(59,108,246,.55);background:rgba(59,108,246,.07);border-radius:6px;pointer-events:none;z-index:3`;
  pages[p.page - 1].el.append(hoverBox);
}

let lastHover = null;
container.addEventListener("mousemove", (e) => {
  const C = window.RT_CONTENT;
  if (!C?.settings.hoverMode || !paraById.size || e.buttons) return;
  const pageEl = e.target.closest?.(".page");
  const p = pageEl ? paragraphAt(pageEl, e.clientY) : null;
  if ((p?.id || null) === lastHover) return;
  lastHover = p?.id || null;
  outline(p);
  C.hoverParagraph(lastHover, () => paraRect(p));
});
container.addEventListener("mouseleave", () => {
  if (!lastHover) return;
  lastHover = null;
  outline(null);
  window.RT_CONTENT?.hoverParagraph(null);
});
container.addEventListener("scroll", () => window.RT_CONTENT?.hideTip(), { passive: true });
container.addEventListener("click", (e) => {
  if (!paraById.size || e.target.closest?.("mark.rt-hl")) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const pageEl = e.target.closest?.(".page");
  const p = pageEl && paragraphAt(pageEl, e.clientY);
  if (p) window.RT_CONTENT?.tapParagraph(p.id);
});

window.RT_VIEWER = {
  hoverParagraph(id, on) {
    const p = on ? paraById.get(id) : null;
    outline(p);
    if (!p) return;
    const r = paraRect(p);
    const box = container.getBoundingClientRect();
    if (r.bottom < box.top || r.top > box.bottom) {
      ignoreScrollUntil = Date.now() + 800;
      container.scrollTo({ top: pages[p.page - 1].el.offsetTop + p.top * scale - container.clientHeight / 3, behavior: "smooth" });
      renderPage(p.page);
    }
  },
  async getParagraphs() {
    if (!pdf) {
      // wait briefly in case a document is still loading
      const ok = await Promise.race([docReady.then(() => true), new Promise((r) => setTimeout(() => r(false), 30000))]);
      if (!ok || !pdf) return { needsFile: true };
    }
    if (!paraCache) paraCache = extractParagraphs();
    const paragraphs = await paraCache;
    return {
      paragraphs: paragraphs.map(({ id, page, text, tag }) => ({ id, page, text, tag })),
      title: window.RT_PAGE_TITLE,
      url: window.RT_SOURCE_URL,
      key: window.RT_PAGE_KEY
    };
  },
  paragraph: (id) => paraById.get(id),
  async ensurePage(n) {
    await docReady;
    return renderPage(n);
  },
  async scrollToParagraph(id) {
    const p = paraById.get(id);
    if (!p) return false;
    ignoreScrollUntil = Date.now() + 800;
    const pg = pages[p.page - 1];
    container.scrollTo({ top: pg.el.offsetTop + p.top * scale - 90, behavior: "smooth" });
    renderPage(p.page);
    flashArea(p);
    return true;
  }
};

// ---------- file picking / drag & drop ----------
async function openLocalFile(file) {
  if (!file) return;
  const data = new Uint8Array(await file.arrayBuffer());
  history.replaceState(null, "", location.pathname);
  await openDoc({ data }, { key: `pdf-file:${file.name}:${file.size}`, title: file.name, sourceUrl: "Local file: " + file.name });
}
$("openFile").onclick = () => $("fileInput").click();
$("pick").onclick = () => $("fileInput").click();
$("fileInput").onchange = (e) => openLocalFile(e.target.files[0]);
window.addEventListener("dragover", (e) => { e.preventDefault(); $("drop").classList.remove("hidden"); $("drop").classList.add("dragging"); });
window.addEventListener("dragleave", (e) => { if (!e.relatedTarget) { $("drop").classList.remove("dragging"); if (pdf) $("drop").classList.add("hidden"); } });
window.addEventListener("drop", (e) => {
  e.preventDefault();
  $("drop").classList.remove("dragging");
  const f = [...e.dataTransfer.files].find((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
  if (f) openLocalFile(f);
  else if (pdf) $("drop").classList.add("hidden");
});

$("panelBtn").onclick = () => {
  if (windowId != null) chrome.sidePanel.open({ windowId }).catch(() => {});
};

// ---------- theme ----------
chrome.storage.sync.get("settings").then(({ settings }) => {
  const t = settings?.theme;
  if (t && t !== "auto") document.documentElement.dataset.theme = t;
});

// ---------- start ----------
const fileParam = new URLSearchParams(location.search).get("file");
if (fileParam) {
  openDoc({ url: fileParam }, { key: keyForUrl(fileParam), title: fileNameFromUrl(fileParam), sourceUrl: fileParam });
} else {
  $("drop").classList.remove("hidden");
}
