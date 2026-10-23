// translate-core.js — 翻译引擎抽象层（审计 O8 / S4）
//
// 为什么单独一个文件：background.js 是 MV3 Service Worker，依赖 chrome.* 无法在
// Node 里直接跑。把"引擎选择 / 译文校验 / 回退链"抽成纯函数模块后，既能被 SW
// importScripts，也能被 tests/ 直接 require 做真实断言。
//
// 要解决的问题（审计 §7 第 1 条）：原先只硬编码 translate.googleapis.com 的
// `client=gtx` 端点 —— 逆向的非公开接口、无 SLA、无商用授权。它是**单点依赖**：
// 美区无官方中字轨时这是主路径，端点一失效整个功能归零（DualSub 即因此被 DMCA 下架）。
//
// 本层做的不是"换掉 Google"，而是把它从**硬编码**降级为**一个可替换的实现**：
//   - 引擎声明式注册（provider 自带 id / label / 能力 / 配额模型）
//   - 主引擎失败时可沿回退链继续尝试，而不是立刻返回空
//   - 译文校验统一在一处（拒绝 URL / HTML / 接口报错文本，对齐 v1 dictionary-core 语义）
//   - 配额模型显式化，把"多久能发一次"从散落的魔法数字变成声明

(function (root) {
  "use strict";

  // ---------- 译文校验（对齐 v1 dictionary-core.js:79-89 的语义）----------
  // 原先 background.js 的 looksClean 只查 URL 一项，明显更弱：接口把
  // "error"/"quota exceeded" 之类的报错文本当译文返回时会直接显示给用户
  // （v1 把这类文本明确列为"污染译文"，既不得显示也不得缓存）。
  const POLLUTION_PATTERNS = [
    /https?:\/\//i,                      // 接口把 URL 原样吐回
    /www\./i,
    /<\/?[a-z][a-z0-9]*\b[^>]*>/i,       // HTML 标记
    /\b(error|quota|limit exceeded|access denied|forbidden|unauthorized)\b/i,
    /\b(too many requests|rate limit|invalid api|missing key)\b/i
  ];

  // 返回 { ok: bool, reason?: string }。reason 用于 HUD 诊断，不面向终端用户。
  function validateTranslation(text) {
    const s = String(text == null ? "" : text).trim();
    if (!s) return { ok: false, reason: "empty" };
    if (s.length > 500) return { ok: false, reason: "too-long" };
    for (const re of POLLUTION_PATTERNS) {
      if (re.test(s)) return { ok: false, reason: "polluted" };
    }
    return { ok: true };
  }

  function looksLikeChinese(text) {
    return /[\u3400-\u9fff]/.test(String(text || ""));
  }

  // ---------- 引擎描述 ----------
  // 每个引擎声明自己的目标语言映射与配额模型。quota 只做声明与合规用途
  // （给调用方一个"最小请求间隔"），不在这里做限流实现——限流归调用方。
  const QUOTA = {
    // gtx 按字节窗口限流，实测表现为短时间大量请求后返回 429。
    // forceDelayMs 是官方未公开、由社区归纳出的安全间隔。
    BYTES_PER_WINDOW: "bytes_per_window",
    REQUESTS_PER_MINUTE: "requests_per_minute",
    NONE: "none"
  };

  function gtxTarget(preference) {
    return preference === "zh-Hant" ? "zh-TW" : "zh-CN";
  }

  // ---- 引擎 1：Google gtx（默认主引擎，无密钥）----
  // 注意：这是**逆向的非公开端点**，无 SLA、无商用授权。之所以仍作为默认，
  // 是因为它零配置可用；但架构上它必须可被替换/关闭（见 TRANSLATION_ENGINES）。
  const gtxEngine = {
    id: "google-gtx",
    label: "Google 翻译（gtx 公开端点）",
    quota: QUOTA.BYTES_PER_WINDOW,
    minIntervalMs: 350,
    buildUrl(text, preference) {
      return "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&dt=t&tl=" +
        encodeURIComponent(gtxTarget(preference)) +
        "&q=" + encodeURIComponent(String(text).slice(0, 900));
    },
    parse(payload) {
      // 响应形如 [[["译文","原文",null,null,1],...],...]
      let out = "";
      const sentences = Array.isArray(payload) && Array.isArray(payload[0]) ? payload[0] : [];
      for (const part of sentences) {
        if (Array.isArray(part) && typeof part[0] === "string") out += part[0];
      }
      return out.trim();
    }
  };

  // ---- 引擎 2：自定义端点（占位，供自建/付费服务接入）----
  // 设计意图：把"换后端"变成改配置而不是改代码。默认不启用（endpoint 为空即跳过）。
  // 期望响应：{ translation: "..." } 或纯文本。
  function makeCustomEngine(config) {
    const cfg = config || {};
    if (!cfg.endpoint) return null;
    return {
      id: "custom",
      label: cfg.label || "自定义端点",
      quota: cfg.quota || QUOTA.REQUESTS_PER_MINUTE,
      minIntervalMs: Number(cfg.minIntervalMs) > 0 ? Number(cfg.minIntervalMs) : 0,
      buildUrl(text, preference) {
        const u = String(cfg.endpoint);
        return u.replace(/\{q\}/g, encodeURIComponent(String(text).slice(0, 900)))
                .replace(/\{target\}/g, encodeURIComponent(gtxTarget(preference)));
      },
      parse(payload) {
        if (typeof payload === "string") return payload.trim();
        if (payload && typeof payload.translation === "string") return payload.translation.trim();
        if (payload && typeof payload.text === "string") return payload.text.trim();
        return "";
      },
      async readResponse(res) {
        // Response 的正文只能读取一次；先读文本，再兼容 JSON 与纯文本端点。
        if (typeof res.text !== "function") return res.json();
        const body = await res.text();
        try {
          return JSON.parse(body);
        } catch (error) {
          const contentType = res.headers && typeof res.headers.get === "function"
            ? res.headers.get("content-type") || "" : "";
          if (/\bjson\b/i.test(contentType)) throw error;
          return body;
        }
      },
      headers: cfg.headers || null
    };
  }

  // 回退链：主引擎失败（网络异常/非 200/译文被校验拒绝）时依次尝试。
  // 默认链只有 gtx —— 但它现在是**链上的一个环节**，新增引擎只是往数组里加。
  function defaultEngines(config) {
    const list = [gtxEngine];
    const custom = makeCustomEngine(config && config.custom);
    if (custom) list.unshift(custom); // 配了自定义端点就优先用（通常用户自建更可控）
    return list;
  }

  // ---------- 可选主机权限推导（O8 的闭环）----------
  //
  // 问题：makeCustomEngine 会构造**用户任意指定**的 https 端点，但 MV3 的跨域
  // 请求受 host_permissions 约束。没有对应权限时 fetch 会被拦，异常被回退链
  // 吞掉 → 继续用 gtx → 用户以为配好了、其实自建端点从未生效（**静默失败**）。
  //
  // 因此这里把"端点 URL → 需要申请的最小 origin pattern"显式推导出来，供调用方
  // 走 chrome.permissions.request()。只接受 https（与 currentEngineConfig 一致），
  // 非 https / 非法 URL 一律返回 null，避免申请出过宽或无效的权限。
  function originPatternFor(endpoint) {
    const s = String(endpoint == null ? "" : endpoint).trim();
    if (!/^https:\/\//i.test(s)) return null;
    let u;
    try { u = new URL(s); } catch (_) { return null; }
    if (!u.hostname) return null;
    // MV3 的 origin pattern 不接受路径与查询串，形如 https://host/*
    return "https://" + u.hostname + "/*";
  }

  // 该引擎链里除内置引擎外，还需要哪些额外 origin。返回去重后的数组。
  // 已授权的调用方可先过滤（见 background.js 的 ensureEnginePermissions）。
  function requiredOrigins(config) {
    const custom = makeCustomEngine(config && config.custom);
    if (!custom) return [];
    const pat = originPatternFor(custom.buildUrl("x", "zh-Hans"));
    return pat ? [pat] : [];
  }

  // ---------- 编排 ----------
  // 依次尝试引擎链；每个引擎的译文都要过 validateTranslation。
  // 返回 { translation, engine, attempts[] }。全链失败时 translation 为 ""。
  //
  // deps: { fetch, now } —— 注入以便测试（不依赖真实网络与时钟）。
  async function translate(text, preference, options) {
    const opts = options || {};
    const engines = opts.engines || defaultEngines(opts.config);
    const deps = opts.deps || {};
    // 明确传 null 表示禁用请求；只有未提供依赖时才使用环境 fetch。
    const doFetch = Object.prototype.hasOwnProperty.call(deps, "fetch")
      ? deps.fetch : (typeof fetch === "function" ? fetch : null);
    const query = String(text == null ? "" : text).slice(0, 900);
    if (!query.trim()) return { translation: "", engine: null, attempts: [] };
    if (!doFetch) return { translation: "", engine: null, attempts: [{ engine: "-", error: "no-fetch" }] };

    const attempts = [];
    for (const engine of engines) {
      if (!engine || typeof engine.buildUrl !== "function") continue;
      try {
        const init = { cache: "no-store" };
        if (engine.headers) init.headers = engine.headers;
        const res = await doFetch(engine.buildUrl(query, preference), init);
        if (!res || !res.ok) {
          attempts.push({ engine: engine.id, error: "HTTP " + (res ? res.status : "?") });
          continue; // 沿回退链继续
        }
        const payload = typeof engine.readResponse === "function"
          ? await engine.readResponse(res) : await res.json();
        const out = engine.parse(payload);
        const verdict = validateTranslation(out);
        if (!verdict.ok) {
          attempts.push({ engine: engine.id, error: verdict.reason });
          continue;
        }
        // 中文目标语言下，非中文结果视为污染（接口偶尔返回原文）
        if (!looksLikeChinese(out)) {
          attempts.push({ engine: engine.id, error: "not-chinese" });
          continue;
        }
        attempts.push({ engine: engine.id, ok: true });
        return { translation: out, engine: engine.id, attempts };
      } catch (e) {
        attempts.push({ engine: engine.id, error: (e && e.message) || String(e) });
        // 继续下一个引擎
      }
    }
    return { translation: "", engine: null, attempts };
  }

  const api = {
    QUOTA,
    gtxEngine,
    makeCustomEngine,
    defaultEngines,
    validateTranslation,
    looksLikeChinese,
    gtxTarget,
    translate,
    originPatternFor,
    requiredOrigins,
    POLLUTION_PATTERNS
  };

  root.DBLensTranslate = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
