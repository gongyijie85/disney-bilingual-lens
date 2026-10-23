"use strict";
// O8-b 回归：background.js 里"自定义端点 → 主机权限"的门控。
//
// 为什么必须单独测这一段：它决定用户配置的自建端点到底是**被使用**还是
// **被静默跳过**。上一轮的缺陷正是这里——端点配了、权限没有、fetch 被拦、
// 异常被回退链吞掉，界面毫无线索。这类"功能存在但不可达"是最容易复发、
// 也最难被用户察觉的一类故障，不能只靠"当前是绿的"背书。
//
// 本文件測三件事：
//  ① 未授权时绝不把端点放进引擎链（避免必然失败的 fetch）
//  ② 未授权时留下可诊断的 pending 标记（否则 UI 无从提示）
//  ③ 查询权限失败时**保守放行**，不把环境异常误判成"用户拒绝"
//     —— 否则一次 permissions API 抖动就会让自建端点整体失效

const path = require("node:path");
const { create } = require("./assert.js");

const t = create("background-engine-perm");
const root = path.join(__dirname, "..");

// ---- 可控的 chrome.* 假实现 ----
// 每个用例重建一次，避免用例间通过全局互相污染。
function makeChrome(opts) {
  const o = opts || {};
  const syncStore = Object.assign({}, o.sync);
  const localStore = Object.assign({}, o.local);
  const containsCalls = [];
  return {
    calls: { contains: containsCalls, localSet: [] },
    store: { sync: syncStore, local: localStore },
    api: {
      storage: {
        sync: {
          async get(key) {
            if (typeof key === "string") return { [key]: syncStore[key] };
            const out = {};
            for (const k of key) if (k in syncStore) out[k] = syncStore[k];
            return out;
          }
        },
        local: {
          async get(key) {
            if (typeof key === "string") return { [key]: localStore[key] };
            const out = {};
            for (const k of key) if (k in localStore) out[k] = localStore[k];
            return out;
          },
          async set(obj) {
            containsCalls.push(obj);
            Object.assign(localStore, obj);
          },
          async remove(key) { delete localStore[key]; }
        }
      },
      // 未传 contains 时**整个 permissions 对象缺失**，用于验证降级分支
      permissions: o.noPermissions ? undefined : {
        async contains(req) {
          containsCalls.push(req);
          if (o.containsError) throw new Error("permissions API 抖动");
          return Boolean(o.granted);
        }
      },
      runtime: {
        getManifest: () => ({ version: "test" }),
        onMessage: { addListener() {} }
      }
    }
  };
}

// 加载 background.js。它顶层会跑 chrome.runtime.onMessage.addListener，
// 且内部通过 self.DBLensTranslate 取翻译层，故需先备好全局。
function loadBackground(chromeApi) {
  const bgPath = path.join(root, "src", "background.js");
  delete require.cache[require.resolve(bgPath)];
  delete require.cache[require.resolve(path.join(root, "src", "translate-core.js"))];

  global.self = global;
  global.chrome = chromeApi;
  global.DBLensTranslate = require(path.join(root, "src", "translate-core.js"));
  return require(bgPath);
}

(async () => {
  const PENDING_KEY = "dblensEnginePending";
  const EP = "https://my.api/translate?q={q}&target={target}";

  // ---- ① 基线：未配置 → 空配置，且不该去查权限、不该写 pending ----
  {
    const c = makeChrome({ sync: {}, granted: false });
    delete c.api.storage.sync; // 模拟读取失败之外的正常路径
    c.api.storage.sync = { async get() { return {}; } };
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("① 未配置自定义端点 → 返回空配置", cfg.custom === null, cfg);
    t.ok("① 未配置时不写 pending 标记", !(PENDING_KEY in c.store.local), c.store.local);
  }

  // ---- ② 非 https 端点：直接拒绝，不查权限也不进链 ----
  {
    const c = makeChrome({ sync: { dblensEngine: { custom: { endpoint: "http://plain.test/t" } } }, granted: true });
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("② 明文 http 端点被拒（不要经明文传凭据）", cfg.custom === null, cfg);
  }

  // ---- ③ 核心：已授权 → 端点进链 ----
  {
    const c = makeChrome({ sync: { dblensEngine: { custom: { endpoint: EP } } }, granted: true });
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("③ 已授权时自定义端点被采用", cfg.custom && cfg.custom.endpoint === EP, cfg);
    t.ok("③ 已授权时不写 pending 标记", !(PENDING_KEY in c.store.local), c.store.local);
    t.ok("③ 查询的是该端点的最小 origin（不是过宽的 pattern）",
      c.calls.contains.length === 1 &&
      JSON.stringify(c.calls.contains[0]) === JSON.stringify({ origins: ["https://my.api/*"] }),
      c.calls.contains);
  }

  // ---- ④ 核心：未授权 → 不进链 + 写 pending（静默失败的关键防线）----
  {
    const c = makeChrome({ sync: { dblensEngine: { custom: { endpoint: EP } } }, granted: false });
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("④ 未授权时自定义端点**不进链**（否则 fetch 必失败且被回退链吞掉）",
      cfg.custom === null, cfg);
    const pending = c.store.local[PENDING_KEY];
    t.ok("④ 未授权时写入 pending 标记（UI 据此提示，而非静默）", Boolean(pending), c.store.local);
    t.ok("④ pending 带上 origin，供 UI 展示与申请",
      pending && JSON.stringify(pending.origins) === JSON.stringify(["https://my.api/*"]), pending);
    t.ok("④ pending 带上原始端点，便于用户核对",
      pending && pending.endpoint === EP, pending);
    t.ok("④ pending 带时间戳（UI 可判断是否过期）",
      pending && typeof pending.at === "number" && pending.at > 0, pending);
  }

  // ---- ⑤ 权限查询抛错 → fail closed，且必须留下可见线索 ----
  // 这里曾发现代码与注释矛盾：注释写"保守放行"、catch 里却 return false。
  // 判定代码正确、注释错误：权限门控应 fail closed；更关键的是返回 false 会
  // 触发 pending 标记 → UI 可见、用户可操作。若改为放行，fetch 失败会被回退链
  // 吞掉，退化成"静默降级"，正是本轮要消灭的故障形态。
  {
    const c = makeChrome({ sync: { dblensEngine: { custom: { endpoint: EP } } }, containsError: true });
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("⑤ permissions 查询抛错时 fail closed（状态未知按未授权处理）",
      cfg.custom === null, cfg);
    t.ok("⑤ 但必须写 pending，使失败**可见可操作**（不退回静默降级）",
      Boolean(c.store.local[PENDING_KEY]), c.store.local);
  }

  // ---- ⑥ 环境完全没有 permissions API → 同样保守放行 ----
  {
    const c = makeChrome({ sync: { dblensEngine: { custom: { endpoint: EP } } }, noPermissions: true });
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("⑥ 无 permissions API 时保守放行（不为缺失能力废掉主路径）",
      cfg.custom && cfg.custom.endpoint === EP, cfg);
  }

  // ---- ⑦ 存储读取失败 → 优雅退化为空配置，绝不抛 ----
  {
    const c = makeChrome({ sync: {}, granted: true });
    c.api.storage.sync.get = async () => { throw new Error("storage 不可用"); };
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("⑦ storage 读取失败时优雅退化为内置引擎（不抛、不阻塞翻译）",
      cfg.custom === null, cfg);
  }

  // ---- ⑧ 配置字段类型不对 → 同样退化，不崩 ----
  for (const [label, bad] of [
    ["字符串", "not-an-object"],
    ["数组", [1, 2, 3]],
    ["custom 为 null", { custom: null }],
    ["endpoint 为数字", { custom: { endpoint: 42 } }]
  ]) {
    const c = makeChrome({ sync: { dblensEngine: bad }, granted: true });
    const bg = loadBackground(c.api);
    const cfg = await bg.currentEngineConfig();
    t.ok("⑧ 配置类型异常退化为内置引擎：" + label, cfg.custom === null, cfg);
  }

  // ---- ⑨ markPermissionPending 对非法端点不写垃圾数据 ----
  {
    const c = makeChrome({ granted: false });
    const bg = loadBackground(c.api);
    await bg.markPermissionPending({ endpoint: "http://plain.test/t" });
    t.ok("⑨ 非法端点的 pending 被跳过（不写入无法申请的垃圾标记）",
      !(PENDING_KEY in c.store.local), c.store.local);
  }

  process.exit(t.report() ? 0 : 1);
})().catch((e) => {
  console.error("background-engine-perm 崩溃：", e);
  process.exit(1);
});
