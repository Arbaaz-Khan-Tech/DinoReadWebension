# Side Reader Translate

A free Chromium extension (Manifest V3) that shows any web page or PDF next to its translation, paragraph by paragraph, in a side panel. Select text to translate it in place, highlight passages in five colors, attach notes, and find everything again later in a searchable library.

- **No API key, no account, no tracking.** Highlights and settings stay in your browser.
- **Web pages and PDFs.** PDFs open in a built-in PDF.js reader with the same translation and highlight tools.
- **100+ languages**, with source-language auto-detection and English as the default target.
- Built for Brave. Works in any Chromium browser (Chrome, Edge, Vivaldi…).

## Install (unpacked)

1. Open `brave://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** → select this `reader-translate` folder
4. Optional, for local PDFs (`file:///…`): open the extension's **Details** and turn on **Allow access to file URLs**
5. Pin the icon to the toolbar

## Use

| Action | How |
|---|---|
| Open the side-by-side translation | Click the toolbar icon, or press **Alt+T** |
| Translate selected text in a bubble | Select text → **🌐 Translate**, or press **Alt+Y**, or right-click → *Translate “…”* |
| Highlight | Select text → click a color dot, or press **Alt+H** |
| Highlight a whole paragraph | Hover a paragraph in the side panel → **⭐** |
| Find a paragraph's translation | Click a paragraph on the page (or PDF) → its translation is highlighted and scrolled into view in the panel |
| Search in the translation | Type in the search box on the Page tab (or **Ctrl+F** in the panel). The rest of the document is translated in the background, and matches show up as it goes. Choose **Translation / Original / Both**. It ignores case and accents. **Enter / Shift+Enter** or ▲▼ step through matches and jump the page to the original. **Only matches** hides everything else |
| Hover mode | Turn on **Hover** in the panel. Hover a paragraph on the page to see its translation in a tooltip (and in the panel). Hover a translation in the panel to outline its original on the page |
| Edit / recolor / delete / add a note | Click a highlight on the page, or use the **⭐ Highlights** tab in the panel |
| All highlights from every page | Panel → **Library ↗**, or right-click the toolbar icon → *My highlights library* |
| Read a PDF | Open a `.pdf` link and click the icon (it opens in the built-in reader), or right-click a PDF link → *Open PDF in Side Reader*, or drag & drop a file |

## Features

- **Side-by-side reading**: original and translation paragraph by paragraph. Click a paragraph to jump to it on the page. **Follow scroll** keeps the panel in sync as you read.
- **English by default**, with 100+ target languages and auto-detection of the source language. The **⇄** button swaps languages.
- **PDF reader** (PDF.js) with selectable text, zoom (Ctrl+wheel), page navigation and highlights saved per document.
- **Highlights saved forever**: 5 colors, notes, and the translation stored with each highlight. They are restored when you revisit the page or reopen the PDF.
- **Library**: search across all highlights, filter by color, open a page at a specific highlight, export to **Markdown**, and back up or restore as **JSON**.
- **Dictionary**: select 1 to 3 words to see alternative meanings by part of speech.
- **Read aloud** with the browser's built-in text-to-speech, for both original and translation.
- **Export** the whole page or PDF as a bilingual Markdown file (the **⤓** button).
- **✍ Text tab** for translating pasted text.
- Font size, show/hide original, main content or whole page, and light/dark theme.

## Translation engines (all free, no key)

1. **On-device Chrome Translator API**: used automatically when the browser has it (Chrome 138+). Brave doesn't ship it.
2. **Google Translate web endpoint** (`translate.googleapis.com`, `client=gtx`): the default in Brave. Paragraphs are sent in batches and retried on rate limits.
3. **MyMemory**: automatic fallback (about 5,000 characters/day without a key).

You can force an engine under ⚙ in the panel. The Google endpoint isn't an official API, so it may throttle very heavy use. The extension backs off and then falls back to MyMemory.

## Privacy

Highlights and settings stay in your browser (`chrome.storage`). Text is sent only to the translation service you're using.
Back up your highlights from the Library with **Backup (JSON)**. Removing the extension deletes them.

## Files

```
manifest.json          MV3 manifest
background.js          service worker: toolbar click, context menus, shortcuts, translation for content scripts
lib/translator.js      engines + batching + cache
lib/languages.js       language list, settings
lib/tabs.js            messaging helpers
content/               selection toolbar, translate bubble, highlights (anchored by text + context)
sidepanel/             side-by-side translation UI
viewer/                PDF reader (uses vendor/pdfjs, PDF.js 6.5.438)
library/               all highlights, export/import
```

Note: scanned PDFs (images without a text layer) have no text to translate. Run them through OCR first.
