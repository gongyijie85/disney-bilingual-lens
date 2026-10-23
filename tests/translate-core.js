"use strict";
// O8 / S4 回归：翻译引擎抽象层。
//
// 要防的是什么：原先 gtx 是**硬编码的唯一实现**，端点一失效（非 200、返回报错文本、
// 返回原文）就整条链路归零，而这是美区无官方中字轨时的主路径。DualSub 已因使用
// 非公开接口被 DMCA 下架，所以这里测的不是"gtx 好不好用"，而是"它是不是可替换的"。
//
// 三组断言：
//  ① 译文校验必须拦住污染文本（URL / HTML / 接口报错 / 超长）
//  ② 回退链：主引擎失败时后续引擎必须被真正尝试，而不是立刻返回空
//  ③ 全链失败时返回空串（调用方据此不缓存，保持"未决"可重试）

const path = require("node:path");
const T = require(path.join(__dirname, "..", "src", "translate-core.js"));
const { create } = require("./assert.js");

const t = create("translate-core");

// 未注入 fetch 时也只允许走本机桩，边界测试不得意外访问真实网络。
let ambientFetchCalls = 0;
globalThis.fetch = async () => {
  ambientFetchCalls += 1;
  return { ok: true, json: async () => [[["全局桩译文"]]] };
};

// ---- ① 译文校验收紧（对齐 v1 dictionary-core.js:79-89 语义）----
{
  const reject = [
    ["URL", "见 https://example.com/x"],
    ["www 开头的裸域", "visit www.example.com"],
    ["HTML 标记", "<b>hello</b>"],
    ["接口报错 error", "Error: something failed"],
    ["配额报错", "quota exceeded"],
    ["限流报错", "Too Many Requests"],
    ["拒绝访问", "access denied"],
    ["空串", "   "],
    ["超长（>500）", "中".repeat(501)]
  ];
  for (const [label, sample] of reject) {
    t.ok("① 校验拒绝：" + label, !T.validateTranslation(sample).ok, { sample: sample.slice(0, 30) });
  }
  const accept = ["你好，世界", "这是一句字幕。", "好的"];
  for (const sample of accept) {
    t.ok("① 校验接受正常译文：" + sample, T.validateTranslation(sample).ok, sample);
  }
  t.ok("① 校验给出可诊断的原因（不是布尔黑洞）",
    T.validateTranslation("https://x.com").reason === "polluted",
    T.validateTranslation("https://x.com"));
}

// ---- ② 回退链：主引擎失败必须继续尝试 ----
(async () => {
  const calls = [];
  const makeDeps = (handler) => ({
    fetch: async (url) => { calls.push(url); return handler(url); }
  });

  // 场景 A：主引擎（custom，优先）失败 → 回退到 gtx 成功
  {
    calls.length = 0;
    const engines = T.defaultEngines({ custom: { endpoint: "https://primary.test/?q={q}" } });
    t.ok("② 前置：自定义引擎排在链首", engines[0].id === "custom", engines.map((e) => e.id));

    const r = await T.translate("Hello there", "zh-Hans", {
      engines,
      deps: makeDeps(async (url) => {
        if (url.includes("primary.test")) return { ok: false, status: 503 };
        return { ok: true, json: async () => [[["你好", "Hello there", null, null, 1]]] };
      })
    });
    t.ok("② 核心：主引擎失败后回退链仍拿到译文", r.translation === "你好", r);
    t.ok("② 核心：确实尝试了两个引擎（而非只打第一个就放弃）", calls.length === 2, calls);
    t.ok("② 结果标注实际生效的引擎", r.engine === "google-gtx", r.engine);
    t.ok("② attempts 记录了失败原因，便于 HUD 诊断",
      r.attempts.some((a) => a.error === "HTTP 503"), r.attempts);
  }

  // 场景 B：主引擎返回被污染的译文 → 视为失败并回退
  {
    calls.length = 0;
    const engines = T.defaultEngines({ custom: { endpoint: "https://primary.test/?q={q}" } });
    const r = await T.translate("Hello there", "zh-Hans", {
      engines,
      deps: makeDeps(async (url) => {
        if (url.includes("primary.test")) return { ok: true, json: async () => ({ translation: "https://oops.example/" }) };
        return { ok: true, json: async () => [[["你好", "Hello there", null, null, 1]]] };
      })
    });
    t.ok("② 核心：主引擎返回污染译文时回退（不是直接显示给用户）", r.translation === "你好", r);
    t.ok("② 污染被判为 polluted", r.attempts.some((a) => a.error === "polluted"), r.attempts);
  }

  // 自定义端点支持纯文本与 JSON；真实 Response 的 body 只能读取一次。
  {
    const engines = [T.makeCustomEngine({ endpoint: "https://primary.test/?q={q}" })];
    for (const [label, body, contentType, expected] of [
      ["纯文本", "你好，世界", "text/plain; charset=utf-8", "你好，世界"],
      ["JSON", '{"translation":"你好，世界"}', "application/json", "你好，世界"]
    ]) {
      const r = await T.translate("Hello there", "zh-Hans", {
        engines,
        deps: { fetch: async () => ({
          ok: true,
          headers: { get: () => contentType },
          text: async () => body,
          json: async () => { throw new Error("body already consumed"); }
        }) }
      });
      t.ok("② 自定义端点接受" + label + "响应", r.translation === expected && r.engine === "custom", r);
    }
  }

  // 场景 C：主引擎返回原文（非中文）→ 视为失败
  {
    calls.length = 0;
    const engines = T.defaultEngines({ custom: { endpoint: "https://primary.test/?q={q}" } });
    const r = await T.translate("Hello there", "zh-Hans", {
      engines,
      deps: makeDeps(async (url) => {
        if (url.includes("primary.test")) return { ok: true, json: async () => ({ translation: "Hello there" }) };
        return { ok: true, json: async () => [[["你好", "Hello there", null, null, 1]]] };
      })
    });
    t.ok("② 非中文结果被拒（接口偶尔原样返回）", r.attempts.some((a) => a.error === "not-chinese"), r.attempts);
  }

  // 场景 D：主引擎抛异常（网络层错误）→ 仍回退
  {
    calls.length = 0;
    const engines = T.defaultEngines({ custom: { endpoint: "https://primary.test/?q={q}" } });
    const r = await T.translate("Hello there", "zh-Hans", {
      engines,
      deps: makeDeps(async (url) => {
        if (url.includes("primary.test")) throw new Error("network down");
        return { ok: true, json: async () => [[["你好", "Hello there", null, null, 1]]] };
      })
    });
    t.ok("② 引擎抛异常也能回退（不冒泡打断链路）", r.translation === "你好", r);
    t.ok("② 异常被记进 attempts", r.attempts.some((a) => a.error === "network down"), r.attempts);
  }

  // ---- ③ 全链失败 → 空串（调用方据此不缓存）----
  {
    calls.length = 0;
    const engines = T.defaultEngines({ custom: { endpoint: "https://primary.test/?q={q}" } });
    const r = await T.translate("Hello there", "zh-Hans", {
      engines,
      deps: makeDeps(async (url) => (url.includes("primary.test")
        ? { ok: false, status: 500 }
        : { ok: false, status: 429 }))
    });
    t.ok("③ 全链失败返回空串", r.translation === "", r);
    t.ok("③ 全链失败时 engine 为 null", r.engine === null, r.engine);
    t.ok("③ 全链失败时两个引擎都被试过", calls.length === 2 && r.attempts.length === 2, { calls: calls.length, attempts: r.attempts.length });
  }

  // ---- 边界：空文本 / 无 fetch 能力 ----
  {
    const r1 = await T.translate("   ", "zh-Hans", { deps: makeDeps(async () => ({ ok: true, json: async () => [] })) });
    t.ok("边界：空文本直接返回而不发请求", r1.translation === "" && r1.attempts.length === 0, r1);
    const before = ambientFetchCalls;
    const r2 = await T.translate("hi", "zh-Hans", { deps: { fetch: null } });
    t.ok("边界：显式 null 表示无 fetch 能力（不抛）",
      r2.translation === "" && r2.attempts.some((a) => a.error === "no-fetch"), r2);
    t.ok("边界：显式禁用 fetch 不得回落全局请求", ambientFetchCalls === before, ambientFetchCalls);
    const beforeGlobal = ambientFetchCalls;
    const r3 = await T.translate("hi", "zh-Hans");
    t.ok("边界：未提供 fetch 时仍可使用全局能力",
      r3.translation === "全局桩译文" && ambientFetchCalls === beforeGlobal + 1, r3);
  }

  // ---- ④ 可选主机权限推导（O8 闭环）----
  // 要防的是什么：自定义端点的 hostname 运行时才知道，若 manifest 未声明
  // optional_host_permissions、或未在用户手势里申请，fetch 会被 MV3 拦截；
  // 而异常会被回退链吞掉 → 继续用 gtx → 用户以为配好了其实从未生效（静默失败）。
  // 因此必须能准确推出"该端点最少需要哪个 origin pattern"。
  {
    const cases = [
      ["https://my.api/v1/translate?q={q}", "https://my.api/*"],
      ["https://my.api:8443/t?q={q}", "https://my.api/*"],
      ["https://sub.domain.example.co.jp/t?q={q}&target={target}", "https://sub.domain.example.co.jp/*"]
    ];
    for (const [input, want] of cases) {
      t.ok("④ 端点推导出最小 origin pattern：" + want, T.originPatternFor(input) === want, { input, got: T.originPatternFor(input) });
    }

    // 非 https 必须拒绝 —— 否则会申请出明文传输的权限面
    const rejects = [
      ["http://insecure.test/t", "http"],
      ["ftp://files.test/t", "ftp"],
      ["", "空串"],
      ["not-a-url", "非 URL"],
      ["https://", "缺 hostname"]
    ];
    for (const [input, label] of rejects) {
      t.ok("④ 非 https / 非法端点被拒绝：" + label, T.originPatternFor(input) === null, { input, got: T.originPatternFor(input) });
    }

    // requiredOrigins：无自定义配置时不申请任何权限（不能无谓扩大权限面）
    t.ok("④ 无自定义配置 → 不需要额外权限", T.requiredOrigins(null).length === 0, T.requiredOrigins(null));
    t.ok("④ 空 custom → 不需要额外权限", T.requiredOrigins({ custom: null }).length === 0, T.requiredOrigins({ custom: null }));
    const need = T.requiredOrigins({ custom: { endpoint: "https://my.api/t?q={q}" } });
    t.ok("④ 配了自定义端点 → 推导出恰好一个 origin", need.length === 1 && need[0] === "https://my.api/*", need);
    // 非法端点不应产出权限请求（解析失败 → 空数组，而非申请出垃圾 pattern）
    t.ok("④ 非法端点不产出权限请求",
      T.requiredOrigins({ custom: { endpoint: "http://plain.test/t" } }).length === 0,
      T.requiredOrigins({ custom: { endpoint: "http://plain.test/t" } }));

    // 幂等：同一端点多引擎重复推导不应产生重复 origin
    const dup = T.requiredOrigins({ custom: { endpoint: "https://my.api/t?q={q}" } });
    t.ok("④ 推导结果稳定可重复", JSON.stringify(dup) === JSON.stringify(need), { dup, need });
  }

  process.exit(t.report() ? 0 : 1);
})();
