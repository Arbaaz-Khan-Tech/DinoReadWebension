export const VIEWER_PATH = "viewer/viewer.html";

export const viewerUrl = (file) => chrome.runtime.getURL(VIEWER_PATH) + "?file=" + encodeURIComponent(file);

export const isViewerUrl = (url) => !!url && url.startsWith(chrome.runtime.getURL(VIEWER_PATH));

export function looksLikePdf(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return /\.pdf$/i.test(u.pathname) || /[?&](format|type)=pdf\b/i.test(u.search);
  } catch { return false; }
}

export function isRestrictedUrl(url) {
  if (!url) return true;
  if (isViewerUrl(url)) return false;
  return /^(chrome|brave|edge|about|devtools|view-source|chrome-extension|chrome-search):/i.test(url) ||
    /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url);
}

// Content scripts get tabs.sendMessage; our own PDF viewer (an extension page) gets a runtime broadcast with a target.
export async function sendToTab(tab, msg) {
  if (isViewerUrl(tab.url)) return chrome.runtime.sendMessage({ ...msg, target: tab.id });
  return chrome.tabs.sendMessage(tab.id, msg);
}

export async function ensureContentScript(tab) {
  if (isViewerUrl(tab.url) || isRestrictedUrl(tab.url)) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "rt-ping" });
  } catch {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content/content.css"] }).catch(() => {});
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content/content.js"] });
  }
}
