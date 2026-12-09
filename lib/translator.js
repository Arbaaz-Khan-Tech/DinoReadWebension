// Free translation, no API key.
//  1. On-device Chrome Translator API (when the browser exposes it; Brave usually does not)
//  2. Google Translate public web endpoint (client=gtx)
//  3. MyMemory public API (fallback, ~5000 chars/day anonymous)

const cache = new Map();
const MAX_CACHE = 3000;
const MAX_CHUNK = 1800;

function remember(key, val) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, val);
}

// Split long text on sentence boundaries so each request stays small.
function chunk(text) {
  if (text.length <= MAX_CHUNK) return [text];
  const parts = text.match(/[^.!?。！？\n]+[.!?。！？\n]*\s*/g) || [text];
  const out = [];
  let cur = "";
  for (const p of parts) {
    if ((cur + p).length > MAX_CHUNK && cur) { out.push(cur); cur = ""; }
    if (p.length > MAX_CHUNK) {
      for (let i = 0; i < p.length; i += MAX_CHUNK) out.push(p.slice(i, i + MAX_CHUNK));
    } else cur += p;
  }
  if (cur) out.push(cur);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FORM = { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" };

// Google throttles bursts with HTTP 429: back off and retry a couple of times.
async function fetchRetry(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { credentials: "omit", ...init });
    if ((res.status === 429 || res.status >= 500) && i < 3) { await sleep(700 * (i + 1) ** 2); continue; }
    return res;
  }
}

async function google(text, tl, sl, withDict) {
  const params = new URLSearchParams({ client: "gtx", sl, tl, dj: "1" });
  params.append("dt", "t");
  if (withDict) params.append("dt", "bd");
  const res = await fetchRetry("https://translate.googleapis.com/translate_a/single?" + params, {
    method: "POST",
    headers: FORM,
    body: new URLSearchParams({ q: text })
  });
  if (!res.ok) throw new Error("Google HTTP " + res.status);
  const data = await res.json();
  const translation = (data.sentences || []).map((s) => s.trans || "").join("");
  const dict = (data.dict || []).map((d) => ({
    pos: d.pos,
    terms: (d.entry || []).slice(0, 6).map((e) => ({ word: e.word, back: (e.reverse_translation || []).slice(0, 3) }))
  }));
  return { translation, detected: data.src || sl, dict };
}

async function mymemory(text, tl, sl) {
  const src = sl === "auto" ? "autodetect" : sl;
  const url = "https://api.mymemory.translated.net/get?" +
    new URLSearchParams({ q: text.slice(0, 500), langpair: `${src}|${tl}` });
  const res = await fetchRetry(url);
  if (!res.ok) throw new Error("MyMemory HTTP " + res.status);
  const data = await res.json();
  if (data.responseStatus && data.responseStatus !== 200) throw new Error(data.responseDetails || "MyMemory error");
  return { translation: data.responseData?.translatedText || "", detected: sl, dict: [] };
}

const onDeviceTranslators = new Map();
async function ondevice(text, tl, sl) {
  if (typeof self.Translator === "undefined") throw new Error("On-device Translator API not available in this browser");
  let src = sl;
  if (src === "auto") {
    if (typeof self.LanguageDetector === "undefined") throw new Error("No on-device language detector");
    const det = await self.LanguageDetector.create();
    src = (await det.detect(text))[0]?.detectedLanguage;
  }
  const key = src + ">" + tl;
  let t = onDeviceTranslators.get(key);
  if (!t) {
    const avail = await self.Translator.availability({ sourceLanguage: src, targetLanguage: tl });
    if (avail === "unavailable") throw new Error("Pair not supported on-device");
    t = await self.Translator.create({ sourceLanguage: src, targetLanguage: tl });
    onDeviceTranslators.set(key, t);
  }
  return { translation: await t.translate(text), detected: src, dict: [] };
}

/**
 * translate("Hola", { to: "en", from: "auto", engine: "auto", dict: false })
 * -> { translation, detected, dict, engine }
 */
export async function translate(text, { to = "en", from = "auto", engine = "auto", dict = false } = {}) {
  text = String(text || "");
  if (!text.trim()) return { translation: "", detected: from, dict: [], engine };
  const key = [engine, from, to, dict ? 1 : 0, text].join("\u0001");
  if (cache.has(key)) return cache.get(key);

  const order =
    engine === "google" ? [google, mymemory] :
    engine === "mymemory" ? [mymemory, google] :
    engine === "ondevice" ? [ondevice, google] :
    [ondevice, google, mymemory].filter((f) => f !== ondevice || typeof self.Translator !== "undefined");

  let lastErr;
  for (const fn of order) {
    try {
      const pieces = chunk(text);
      const results = [];
      for (const p of pieces) results.push(await fn(p, to, from, dict && pieces.length === 1));
      const out = {
        translation: results.map((r) => r.translation).join(pieces.length > 1 ? " " : ""),
        detected: results[0]?.detected || from,
        dict: results[0]?.dict || [],
        engine: fn.name
      };
      remember(key, out);
      return out;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("Translation failed");
}

// Many texts in one request (Google's batch endpoint). Returns [{translation, detected}] in order.
async function googleBatch(texts, tl, sl) {
  const body = new URLSearchParams();
  for (const t of texts) body.append("q", t);
  const params = new URLSearchParams({ client: "gtx", format: "text", sl, tl });
  const res = await fetchRetry("https://translate.googleapis.com/translate_a/t?" + params, { method: "POST", headers: FORM, body });
  if (!res.ok) throw new Error("Google HTTP " + res.status);
  let data = await res.json();
  if (texts.length === 1 && (typeof data === "string")) data = [data];
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("Unexpected batch response");
  return data.map((el) => Array.isArray(el) ? { translation: el[0], detected: el[1] || sl } : { translation: el, detected: sl });
}

const BATCH_CHARS = 4000;
const BATCH_ITEMS = 40;

/**
 * translateMany(["a", "b"], opts) -> [{translation, detected, engine} | {error}]
 * Uses the batch endpoint when possible, falls back to one-by-one translate().
 */
export async function translateMany(texts, { to = "en", from = "auto", engine = "auto" } = {}) {
  const out = new Array(texts.length);
  const todo = [];
  texts.forEach((t, i) => {
    const key = [engine, from, to, 0, t].join("\u0001");
    if (cache.has(key)) out[i] = cache.get(key);
    else todo.push(i);
  });
  const batchable = (engine === "google" || (engine === "auto" && typeof self.Translator === "undefined"));
  const single = async (i) => {
    try { out[i] = await translate(texts[i], { to, from, engine }); }
    catch (e) { out[i] = { error: String(e.message || e) }; }
  };
  if (!batchable) {
    for (const i of todo) await single(i);
    return out;
  }
  // group into batches
  const groups = [];
  let cur = [], size = 0;
  for (const i of todo) {
    const len = texts[i].length;
    if (len > BATCH_CHARS) { groups.push([i]); continue; }
    if (cur.length && (size + len > BATCH_CHARS || cur.length >= BATCH_ITEMS)) { groups.push(cur); cur = []; size = 0; }
    cur.push(i); size += len;
  }
  if (cur.length) groups.push(cur);
  for (const g of groups) {
    if (g.length === 1 && texts[g[0]].length > BATCH_CHARS) { await single(g[0]); continue; }
    try {
      const res = await googleBatch(g.map((i) => texts[i]), to, from);
      g.forEach((i, k) => {
        const r = { translation: res[k].translation, detected: res[k].detected, dict: [], engine: "google" };
        remember([engine, from, to, 0, texts[i]].join("\u0001"), r);
        out[i] = r;
      });
    } catch {
      for (const i of g) await single(i); // falls back to other engines
    }
  }
  return out;
}
