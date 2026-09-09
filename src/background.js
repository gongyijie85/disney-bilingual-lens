// background.js — Service Worker：翻译与词典代理 + 本机缓存
// 字幕抓取与解析在 content script（同源）完成；此处只负责跨域文本服务。
const CACHE_PREFIX = "dblens:v1:";
const CACHE_INDEX = "dblens:v1:index";
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
const CACHE_MAX = 500;

// ---------- 缓存 ----------

function cacheKey(identity) {
  let h = 2166136261;
  for (let i = 0; i < identity.length; i++) {
    h ^= identity.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return CACHE_PREFIX + (h >>> 0).toString(36);
}

async function cacheGet(identity) {
  const key = cacheKey(identity);
  const bag = await chrome.storage.local.get(key);
  const entry = bag[key];
  if (!entry || entry.identity !== identity || Date.now() - entry.at > CACHE_TTL_MS) return null;
  return entry.value;
}

async function cachePut(identity, value) {
  try {
    const key = cacheKey(identity);
    const bag = await chrome.storage.local.get(CACHE_INDEX);
    const index = Array.isArray(bag[CACHE_INDEX]) ? bag[CACHE_INDEX] : [];
    const next = index.filter((e) => e.key !== key);
    next.push({ key, at: Date.now() });
    const evict = next.length > CACHE_MAX ? next.splice(0, next.length - CACHE_MAX).map((e) => e.key) : [];
    const payload = { [key]: { identity, at: Date.now(), value }, [CACHE_INDEX]: next };
    if (evict.length) {
      await chrome.storage.local.remove(evict);
    }
    await chrome.storage.local.set(payload);
  } catch (_) {}
}

// ---------- Google 翻译（gtx 公开端点，无需密钥）----------

function gtxTarget(preference) {
  return preference === "zh-Hant" ? "zh-TW" : "zh-CN";
}

function looksLikeChinese(text) {
  return /[\u3400-\u9fff]/.test(String(text || ""));
}

function looksClean(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (/https?:\/\/|www\./i.test(s)) return false; // 接口把 URL 原样吐回说明没翻译
  return true;
}

async function googleTranslate(text, preference) {
  const query = String(text || "").slice(0, 900);
  if (!query.trim()) return "";
  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&dt=t&tl=" +
    encodeURIComponent(gtxTarget(preference)) +
    "&q=" +
    encodeURIComponent(query);
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const payload = await res.json();
  // 响应形如 [[["译文","原文",null,null,1],...],...]
  let out = "";
  const sentences = Array.isArray(payload) && Array.isArray(payload[0]) ? payload[0] : [];
  for (const part of sentences) {
    if (Array.isArray(part) && typeof part[0] === "string") out += part[0];
  }
  out = out.trim();
  if (!looksClean(out)) return "";
  return out;
}

// ---------- 免费英文词典（dictionaryapi.dev）----------

async function dictionaryLookup(word) {
  const url = "https://api.dictionaryapi.dev/api/v2/entries/en/" + encodeURIComponent(word);
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) return null;
  const entries = await res.json();
  if (!Array.isArray(entries) || !entries.length) return null;
  const result = { phonetic: "", audio: "", partOfSpeech: "", definition: "", example: "" };
  for (const entry of entries) {
    if (!result.phonetic && typeof entry.phonetic === "string") result.phonetic = entry.phonetic;
    if (!result.phonetic && Array.isArray(entry.phonetics)) {
      const p = entry.phonetics.find((x) => x && typeof x.text === "string" && x.text);
      if (p) result.phonetic = p.text;
    }
    for (const ph of entry.meanings || []) {
      if (!result.partOfSpeech && ph.partOfSpeech) result.partOfSpeech = ph.partOfSpeech;
      for (const def of ph.definitions || []) {
        if (!result.definition && def.definition) result.definition = def.definition;
        if (!result.example && def.example) result.example = def.example;
        if (result.definition && result.example) break;
      }
      if (result.definition && result.example) break;
    }
    for (const p of entry.phonetics || []) {
      if (!result.audio && p && typeof p.audio === "string" && p.audio) result.audio = p.audio;
    }
    if (result.definition && result.phonetic && result.audio) break;
  }
  return result;
}

// ---------- 消息处理 ----------

async function handleTranslate(message) {
  const text = String(message.text || "");
  const preference = message.preference === "zh-Hant" ? "zh-Hant" : "zh-Hans";
  if (!text.trim()) return { ok: true, translation: "" };
  const identity = "t|" + preference + "|" + text.toLowerCase().replace(/\s+/g, " ").trim();
  const cached = await cacheGet(identity);
  if (cached !== null) return { ok: true, translation: cached, cached: true };
  const translation = await googleTranslate(text, preference);
  if (translation && looksLikeChinese(translation)) {
    await cachePut(identity, translation);
  }
  return { ok: true, translation };
}

async function handleLookup(message) {
  const word = String(message.word || "").toLowerCase();
  const context = String(message.context || "");
  const preference = message.preference === "zh-Hant" ? "zh-Hant" : "zh-Hans";
  if (!/^[a-z][a-z'’-]*$/.test(word)) return { ok: false, error: "不是可查询的英文单词" };

  const identity = "w|" + preference + "|" + word;
  const cached = await cacheGet(identity);
  if (cached) return { ok: true, result: cached, cached: true };

  let dict = null;
  let wordZh = "";
  let contextZh = "";
  const failures = [];
  try { dict = await dictionaryLookup(word); } catch (e) { failures.push("dict:" + e.message); }

  // 单词翻译与语境翻译并行；语境失败不影响单词结果
  const jobs = [
    googleTranslate(word, preference).then((t) => { wordZh = t; }).catch((e) => failures.push("word:" + e.message)),
    context.trim()
      ? googleTranslate(context.slice(0, 300), preference).then((t) => { contextZh = t; }).catch(() => {})
      : Promise.resolve()
  ];
  await Promise.all(jobs);

  const result = {
    word,
    phonetic: dict ? dict.phonetic : "",
    audio: dict ? dict.audio : "",
    partOfSpeech: dict ? dict.partOfSpeech : "",
    definition: dict ? dict.definition : "",
    example: dict ? dict.example : "",
    wordZh,
    contextZh,
    usedFallback: !dict && !wordZh
  };
  if (wordZh || dict) await cachePut(identity, result);
  return { ok: true, result };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "translate-text") {
    handleTranslate(message).then(sendResponse).catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message && message.type === "lookup-word") {
    handleLookup(message).then(sendResponse).catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message && message.type === "ping") {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
    return false;
  }
  return false;
});
