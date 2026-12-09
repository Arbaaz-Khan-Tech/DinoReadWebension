import { translate } from "./lib/translator.js";
import { getSettings } from "./lib/languages.js";
import { viewerUrl, isViewerUrl, looksLikePdf, sendToTab, ensureContentScript } from "./lib/tabs.js";

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "rt-translate", title: "Translate “%s”", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "rt-highlight", title: "Highlight && save “%s”", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "rt-open", title: "Translate this page side by side", contexts: ["page"] });
    chrome.contextMenus.create({ id: "rt-pdf-link", title: "Open PDF in Side Reader", contexts: ["link"] });
    chrome.contextMenus.create({ id: "rt-library", title: "My highlights library", contexts: ["action"] });
    chrome.contextMenus.create({ id: "rt-open-file", title: "Open a local PDF…", contexts: ["action"] });
  });
});

async function openSidePanel(tab) {
  // Must be called synchronously from the user gesture (no await before it).
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (e) {
    // Fallback: a narrow popup window locked to this tab.
    const url = chrome.runtime.getURL("sidepanel/sidepanel.html") + "?tabId=" + tab.id;
    chrome.windows.create({ url, type: "popup", width: 480, height: 900 });
  }
}

function maybeOpenPdfViewer(tab) {
  if (tab.url && !isViewerUrl(tab.url) && looksLikePdf(tab.url)) {
    chrome.tabs.update(tab.id, { url: viewerUrl(tab.url) });
  }
}

chrome.action.onClicked.addListener((tab) => {
  openSidePanel(tab);
  maybeOpenPdfViewer(tab);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  switch (info.menuItemId) {
    case "rt-translate":
      openSidePanel(tab);
      await ensureContentScript(tab).catch(() => {});
      sendToTab(tab, { type: "rt-translate-selection", text: info.selectionText }).catch(() => {});
      break;
    case "rt-highlight":
      await ensureContentScript(tab).catch(() => {});
      sendToTab(tab, { type: "rt-highlight-selection" }).catch(() => {});
      break;
    case "rt-open":
      openSidePanel(tab);
      maybeOpenPdfViewer(tab);
      break;
    case "rt-pdf-link":
      chrome.tabs.create({ url: viewerUrl(info.linkUrl), index: tab.index + 1 });
      break;
    case "rt-library":
      chrome.tabs.create({ url: chrome.runtime.getURL("library/library.html") });
      break;
    case "rt-open-file":
      chrome.tabs.create({ url: chrome.runtime.getURL("viewer/viewer.html") });
      break;
  }
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  await ensureContentScript(tab).catch(() => {});
  const type = command === "highlight-selection" ? "rt-highlight-selection" : "rt-translate-selection";
  sendToTab(tab, { type }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== undefined) return; // addressed to a viewer tab, not to us
  if (msg.type === "rt-translate") {
    (async () => {
      const s = await getSettings();
      return translate(msg.text, {
        to: msg.to || s.targetLang,
        from: msg.from || s.sourceLang,
        engine: s.engine,
        dict: !!msg.dict
      });
    })().then((r) => sendResponse({ ok: true, ...r }), (e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg.type === "rt-open-library") {
    chrome.tabs.create({ url: chrome.runtime.getURL("library/library.html") + (msg.query ? "?q=" + encodeURIComponent(msg.query) : "") });
  }
  if (msg.type === "rt-open-viewer" && sender.tab) {
    chrome.tabs.update(msg.tabId || sender.tab.id, { url: viewerUrl(msg.file) });
  }
});
