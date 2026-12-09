import { viewerUrl } from "../lib/tabs.js";
import { getSettings } from "../lib/languages.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const COLORS = ["yellow", "green", "blue", "pink", "orange"];
let colorFilter = null;
let editing = null;

const S = await getSettings();
if (S.theme !== "auto") document.documentElement.dataset.theme = S.theme;
$("q").value = new URLSearchParams(location.search).get("q") || "";

async function loadAll() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith("hl:")).map(([k, v]) => ({ storeKey: k, ...v }));
}

function hlText(s, q) {
  const e = esc(s);
  if (!q) return e;
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return e.replace(re, (m) => `<mark class="m">${m}</mark>`);
}

function openUrl(page) {
  if (page.key.startsWith("pdf-file:")) return null;
  if (page.key.startsWith("pdf:")) return viewerUrl(page.key.slice(4));
  return page.url || page.key;
}

async function render() {
  const pages = await loadAll();
  const q = $("q").value.trim().toLowerCase();
  const total = pages.reduce((n, p) => n + p.items.length, 0);
  $("stats").textContent = `${total} highlight${total === 1 ? "" : "s"} on ${pages.length} page${pages.length === 1 ? "" : "s"}`;

  const sort = $("sort").value;
  pages.sort((a, b) =>
    sort === "title" ? (a.title || "").localeCompare(b.title || "") :
    sort === "count" ? b.items.length - a.items.length : (b.updatedAt || 0) - (a.updatedAt || 0));

  const html = [];
  for (const page of pages) {
    const inPage = q && [page.title, page.url].join(" ").toLowerCase().includes(q);
    const items = page.items
      .filter((h) => !colorFilter || h.color === colorFilter)
      .filter((h) => !q || inPage || [h.quote, h.translation, h.note].join(" ").toLowerCase().includes(q))
      .sort((a, b) => (a.page || 0) - (b.page || 0) || (a.start || 0) - (b.start || 0));
    if (!items.length) continue;
    const url = openUrl(page);
    html.push(`<section class="group" data-key="${esc(page.storeKey)}">
      <h2>${url ? `<a href="#" data-open="">${hlText(page.title || page.url, q)}</a>` : hlText(page.title, q)}
        ${page.pdf ? `<span class="tag">PDF</span>` : ""}<span class="tag">${page.items.length}</span></h2>
      <div class="src">${esc(page.url || "")}
        ${!url ? `<span>(local file — open it again with 📂 to see highlights in place)</span>` : ""}
        <button data-delpage="" title="Delete all highlights of this page">delete all</button></div>
      <div class="items">${items.map((h) => `
        <div class="hl" data-id="${h.id}" data-color="${h.color}">
          <div class="q">${hlText(h.quote, q)}</div>
          ${h.translation ? `<div class="tr">${hlText(h.translation, q)}</div>` : ""}
          ${editing === h.id
            ? `<textarea data-note>${esc(h.note || "")}</textarea>`
            : h.note ? `<div class="note">📝 ${hlText(h.note, q)}</div>` : ""}
          <div class="row">
            ${h.page ? `page ${h.page} · ` : ""}${new Date(h.createdAt).toLocaleString()}
            <span class="spacer"></span>
            ${url ? `<button data-jump="">↗ Open at highlight</button>` : ""}
            <button data-edit="">${editing === h.id ? "Done" : "📝 Note"}</button>
            <button data-copy="">📋</button>
            <button data-del="">🗑</button>
          </div>
        </div>`).join("")}</div>
    </section>`);
  }
  $("list").innerHTML = html.join("") || `<div class="empty">${total ? "Nothing matches your search." :
    "No highlights yet.<br><br>Open any web page or PDF, select text, and pick a color in the little toolbar.<br>Everything you highlight shows up here."}</div>`;
}

$("colorFilter").innerHTML = `<button class="all on" data-c="" title="All colors"></button>` +
  COLORS.map((c) => `<button data-color="${c}" data-c="${c}" title="${c}"></button>`).join("");
$("colorFilter").onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  colorFilter = b.dataset.c || null;
  $("colorFilter").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  render();
};
$("q").oninput = render;
$("sort").onchange = render;

async function mutate(storeKey, fn) {
  const data = (await chrome.storage.local.get(storeKey))[storeKey];
  if (!data) return;
  data.items = fn(data.items);
  data.updatedAt = Date.now();
  if (data.items.length) await chrome.storage.local.set({ [storeKey]: data });
  else await chrome.storage.local.remove(storeKey);
}

$("list").addEventListener("click", async (e) => {
  const group = e.target.closest(".group");
  if (!group) return;
  const storeKey = group.dataset.key;
  const page = (await chrome.storage.local.get(storeKey))[storeKey];
  if (!page) return;
  const card = e.target.closest(".hl");
  const id = card?.dataset.id;
  const h = page.items.find((x) => x.id === id);
  const t = e.target.closest("[data-open],[data-jump],[data-edit],[data-copy],[data-del],[data-delpage]");
  if (!t) return;
  e.preventDefault();
  if (t.hasAttribute("data-open") || t.hasAttribute("data-jump")) {
    if (h) await chrome.storage.local.set({ "rt-pending-jump": { key: page.key, id: h.id, page: h.page, at: Date.now() } });
    chrome.tabs.create({ url: openUrl(page) });
  }
  if (t.hasAttribute("data-edit")) {
    if (editing === id) {
      const v = card.querySelector("textarea").value;
      editing = null;
      await mutate(storeKey, (items) => items.map((x) => (x.id === id ? { ...x, note: v } : x)));
    } else { editing = id; render(); }
  }
  if (t.hasAttribute("data-copy")) navigator.clipboard.writeText(h.quote + (h.translation ? "\n— " + h.translation : "") + (h.note ? "\nNote: " + h.note : ""));
  if (t.hasAttribute("data-del")) await mutate(storeKey, (items) => items.filter((x) => x.id !== id));
  if (t.hasAttribute("data-delpage") && confirm(`Delete all ${page.items.length} highlights from “${page.title}”?`)) {
    await chrome.storage.local.remove(storeKey);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.keys(changes).some((k) => k.startsWith("hl:"))) render();
});

function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const stamp = () => new Date().toISOString().slice(0, 10);

$("exportJson").onclick = async () => {
  const pages = await loadAll();
  download(`side-reader-highlights-${stamp()}.json`, JSON.stringify({ version: 1, exportedAt: Date.now(), pages }, null, 2), "application/json");
};
$("exportMd").onclick = async () => {
  const pages = await loadAll();
  const out = [`# My highlights (${stamp()})`, ""];
  for (const p of pages) {
    out.push(`## ${p.title || p.url}`, `<${p.url}>`, "");
    for (const h of p.items) {
      out.push(`> ${h.quote}`, "");
      if (h.translation) out.push(`*${h.translation}*`, "");
      if (h.note) out.push(`Note: ${h.note}`, "");
      out.push(`— ${h.page ? "page " + h.page + ", " : ""}${h.color}, ${new Date(h.createdAt).toLocaleDateString()}`, "");
    }
  }
  download(`side-reader-highlights-${stamp()}.md`, out.join("\n"), "text/markdown");
};
$("importBtn").onclick = () => $("importFile").click();
$("importFile").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    let added = 0;
    for (const p of data.pages || []) {
      const k = p.storeKey || "hl:" + p.key;
      const cur = (await chrome.storage.local.get(k))[k];
      const ids = new Set((cur?.items || []).map((h) => h.id));
      const merged = [...(cur?.items || []), ...p.items.filter((h) => !ids.has(h.id))];
      added += merged.length - (cur?.items.length || 0);
      const { storeKey, ...rest } = p;
      await chrome.storage.local.set({ [k]: { ...rest, ...(cur || {}), items: merged, updatedAt: Date.now() } });
    }
    alert(`Restored ${added} highlight(s).`);
  } catch (err) {
    alert("That file doesn't look like a Side Reader backup: " + err.message);
  }
  e.target.value = "";
};
$("openPdf").onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL("viewer/viewer.html") });

render();
