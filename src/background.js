// background.js — Service Worker：翻译与词典代理 + 本机缓存
// 字幕抓取与解析在 content script（同源）完成；此处只负责跨域文本服务。
//
// 翻译部分走 translate-core.js 的引擎抽象层（审计 O8/S4）：gtx 从"唯一实现"
// 降级为"链上一个可替换的引擎"，并统一了译文校验（拒绝 URL/HTML/接口报错文本）。
//
// 加载方式随 manifest 形态而变：
//   - Chrome MV3 service_worker：单个脚本入口，需显式 importScripts
//   - Firefox background.scripts：manifest 里按序加载，**不能**再调 importScripts
//     （事件页上下文里该 API 不存在，调用会直接抛错）
// 因此这里做能力判断，两种形态都能跑。
if (typeof importScripts === "function" && !self.DBLensTranslate) {
  importScripts("translate-core.js");
}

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

// ---------- 翻译（引擎抽象层见 translate-core.js）----------
//
// 原先这里硬编码 gtx 端点、并自带一份较弱的 looksClean（只查 URL）。现在：
//   - 引擎选择、回退链、译文校验全部下沉到 translate-core.js（可被 Node 测试直接跑）
//   - 本文件只负责：读配置、调用、按"是否可缓存"落盘
//
// 调用方约定（与开发边界）：translate-core 返回的 translation 已通过校验，
// 空串即"本链全部失败"，**不得缓存**（审计 B2 的同类语义）。

// 自定义端点配置存放在 storage.sync（键 dblensEngine），便于用户不改代码接入
// 自建/付费服务。这是把 gtx 从"唯一实现"变成"可替换实现"的**用户侧开关**：
// 设置 { custom: { endpoint: "https://your.api/translate?q={q}&target={target}",
//                label: "...", headers: {...} } } 即可让它排在链首。
// 读取失败（首次运行、字段缺失、类型不对）一律返回空配置，
// 等价于"只有 gtx 一个引擎"——即配置错误不会让翻译功能整体失效。
//
// 【权限闭环 · O8 补充】MV3 下跨域请求必须持有对应 host 权限。自制端点的主机名
// 在运行时才知道，故 manifest 声明了 `optional_host_permissions: ["https://*/*"]`。
// 若用户已配置端点但未授权，这里**不会**把该引擎放进链里 —— 否则 fetch 必被拦、
// 异常被回退链吞掉、用户只看到"配置没生效"却毫无线索（静默失败）。
// 正确做法是：返回空配置 + 在 storage 留下待授权标记，由 popup 在用户手势里申请。
async function currentEngineConfig() {
  try {
    const bag = await chrome.storage.sync.get("dblensEngine");
    const cfg = bag && bag.dblensEngine;
    if (!cfg || typeof cfg !== "object") return { custom: null };
    const custom = cfg.custom;
    if (!custom || typeof custom.endpoint !== "string" || !/^https:\/\//i.test(custom.endpoint)) {
      return { custom: null }; // 只接受 https，避免凭据经明文传输
    }
    if (!(await hasEnginePermission(custom))) {
      // 未授权：不静默硬试，标记 pending 让 UI 能给出明确提示并触发申请
      await markPermissionPending(custom);
      return { custom: null };
    }
    return { custom };
  } catch (_) {
    return { custom: null };
  }
}

// 该自定义端点所需的 origin 是否已在授权范围内。
//
// 判据（经测试澄清，见 tests/background-engine-perm.js ⑤⑥）：
//   - 端点不需要额外 origin（内置引擎）            → true
//   - 环境**根本没有** permissions API（老环境/测试桩）→ true（能力缺失≠用户拒绝）
//   - permissions.contains **查询抛错**             → false（fail closed）
//   - 查询成功                                     → 按其结果
//
// 为什么"能力缺失放行、查询失败拒绝"看似矛盾、实则一致：
//   前者是**环境不具备该能力**，此时无从判断，放行让 fetch 自证；
//   后者是**能力存在却用不了**，说明状态未知，按权限门控惯例 fail closed。
//   关键在于返回 false 会写 pending 标记 → UI 可见、用户可操作；
//   若改成放行，fetch 失败会被回退链吞掉，又退回"静默降级"。
async function hasEnginePermission(custom) {
  const T = self.DBLensTranslate;
  if (!T || typeof T.requiredOrigins !== "function") return true;
  const origins = T.requiredOrigins({ custom });
  if (!origins.length) return true;
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") return true;
  try {
    return await chrome.permissions.contains({ origins });
  } catch (_) {
    return false; // 状态未知 → 拒绝，并让上层写 pending（可见优于静默）
  }
}

const PERMISSION_PENDING_KEY = "dblensEnginePending";

async function markPermissionPending(custom) {
  try {
    const T = self.DBLensTranslate;
    const origins = T && T.requiredOrigins ? T.requiredOrigins({ custom }) : [];
    if (!origins.length) return;
    await chrome.storage.local.set({
      [PERMISSION_PENDING_KEY]: { origins, endpoint: custom.endpoint, at: Date.now() }
    });
  } catch (_) {}
}

async function googleTranslate(text, preference) {
  const T = self.DBLensTranslate;
  if (!T) throw new Error("translate-core 未加载");
  const config = await currentEngineConfig();
  const result = await T.translate(text, preference, { config });
  if (!result.translation) {
    const reasons = (result.attempts || []).filter((a) => a.error)
      .map((a) => a.engine + ": " + a.error).join("；");
    throw new Error(reasons || "暂未获得译文，请稍后重试");
  }
  return result.translation;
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
  if (cached) return { ok: true, translation: cached, cached: true };
  // translate-core 已保证非空结果必为"看起来像中文且未被污染"，
  // 故此处只需判空：空串表示全链失败 → 不缓存（保持未决，允许重试）。
  try {
    const translation = await googleTranslate(text, preference);
    await cachePut(identity, translation);
    return { ok: true, translation };
  } catch (e) {
    // content 根据 ok 决定是否缓存：服务故障必须保持可重试失败。
    return { ok: false, translation: "", retryable: true, error: e.message || "翻译暂时失败" };
  }
}

async function handleLookup(message) {
  const word = String(message.word || "").toLowerCase();
  const context = String(message.context || "");
  const preference = message.preference === "zh-Hant" ? "zh-Hant" : "zh-Hans";
  if (!/^[a-z][a-z'’-]*$/.test(word)) return { ok: false, error: "不是可查询的英文单词" };

  const identity = "w|" + preference + "|" + word;
  const cached = await cacheGet(identity);
  // 当前句独立使用按句缓存；历史词级缓存中的 contextZh 不再使用。
  const contextJob = context.trim()
    ? handleTranslate({ text: context.slice(0, 300), preference })
      .then((r) => r.ok ? r.translation : "").catch(() => "")
    : Promise.resolve("");

  if (cached) {
    const contextZh = await contextJob;
    return { ok: true, result: { ...cached, contextZh }, cached: true };
  }

  let dict = null;
  let wordZh = "";
  try { dict = await dictionaryLookup(word); } catch (_) {}
  try { wordZh = await googleTranslate(word, preference); } catch (_) {}
  const contextZh = await contextJob;
  const result = {
    word,
    phonetic: dict ? dict.phonetic : "",
    audio: dict ? dict.audio : "",
    partOfSpeech: dict ? dict.partOfSpeech : "",
    definition: dict ? dict.definition : "",
    example: dict ? dict.example : "",
    wordZh,
    usedFallback: !dict && !wordZh
  };
  if (wordZh || dict) await cachePut(identity, result);
  return { ok: true, result: { ...result, contextZh } };
}

// 关于"申请权限"：刻意**不**在这里提供 request 入口。
// chrome.permissions.request 必须在用户手势期间调用，而手势不会跨越 sendMessage
// 传到 Service Worker（会报 "Must be handling a user gesture"）。因此该动作只能
// 由 popup 在按钮点击里直接发起（见 popup/popup.js 的 grantPermission）。
// 本文件只负责**检测**授权状态并在缺失时标记 pending —— 检测不需要手势。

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

// 仅测试用导出：浏览器环境（Service Worker / 事件页）里没有 module，
// 因此这段在正常运行时完全不可达，不会给生产代码增加任何行为。
// 目的是让 O8-b 的权限门控能被真实断言覆盖 —— 那段逻辑若只靠"当前是绿的"
// 来背书，等于没测（它决定自定义端点是否可用，属静默失败高发区）。
if (typeof module === "object" && module.exports) {
  module.exports = {
    currentEngineConfig,
    hasEnginePermission,
    markPermissionPending,
    PERMISSION_PENDING_KEY,
    handleTranslate,
    handleLookup
  };
}
