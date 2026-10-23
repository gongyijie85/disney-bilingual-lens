"use strict";
// B9 回归：两份 manifest 的易漂移字段必须一致。
//
// 审计原文：`manifest.json` 与 `firefox-manifest.json` 各存一份 version 与
// host_permissions，而 `build.ps1:11` 只从前者读版本号 —— 也就是说 Firefox 包
// 可能被打上**与 Chrome 包不同的版本号**，且没有任何检查会红。
//
// 更隐蔽的后果：两个包都叫同一个扩展名，用户从两条渠道装上后，
// 版本比较与升级判定会出错（Firefox 侧会认为已是最新而不更新）。
//
// 本用例把"必须一致"的字段固化下来。`description`、`background` 等**应当**不同
// 的字段不在此列。

const fs = require("node:fs");
const path = require("node:path");
const { create } = require("./assert.js");

const t = create("manifest-consistency");
const root = path.join(__dirname, "..");

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
}

const chrome = readJson("manifest.json");
const firefox = readJson("firefox-manifest.json");

// ---- 版本号：核心断言 ----
t.ok("B9 核心：两份 manifest 版本号一致",
  chrome.version === firefox.version,
  { chrome: chrome.version, firefox: firefox.version });

// 版本号形状（防止写成 "v2.2.9" 或 "2.2" 这类商店会拒的格式）
t.ok("B9 版本号符合商店要求（1~4 段纯数字）",
  /^\d+(\.\d+){0,3}$/.test(String(chrome.version)), chrome.version);

// ---- 权限：漂移会导致一个平台可用、另一个平台静默失效 ----
t.ok("B9 permissions 一致",
  JSON.stringify(chrome.permissions) === JSON.stringify(firefox.permissions),
  { chrome: chrome.permissions, firefox: firefox.permissions });

t.ok("B9 host_permissions 一致（新增域名必须两边都加）",
  JSON.stringify(chrome.host_permissions) === JSON.stringify(firefox.host_permissions),
  { chrome: chrome.host_permissions, firefox: firefox.host_permissions });

// ---- 可选主机权限：O8 自定义端点若缺此项，运行时申请会被拒绝 ----
// 这条不是"两份一致"类断言，而是"manifest 必须满足代码的实际需求"类断言：
// translate-core 会构造用户指定的任意 https 端点，manifest 必须能承接该请求，
// 否则 fetch 被拦、异常被回退链吞掉，用户看到的是"配置了但没生效"（静默失败）。
t.ok("B9 声明了 optional_host_permissions（自定义端点运行时申请的前提）",
  Array.isArray(chrome.optional_host_permissions) && chrome.optional_host_permissions.length > 0,
  chrome.optional_host_permissions);

t.ok("B9 optional_host_permissions 两份一致",
  JSON.stringify(chrome.optional_host_permissions) === JSON.stringify(firefox.optional_host_permissions),
  { chrome: chrome.optional_host_permissions, firefox: firefox.optional_host_permissions });

// 覆盖范围必须能容纳任意 https 主机，否则用户的自定义端点可能落在范围外
t.ok("B9 optional_host_permissions 覆盖任意 https 主机",
  (chrome.optional_host_permissions || []).some((p) => p === "https://*/*"),
  chrome.optional_host_permissions);

// ---- 内容脚本：注入点漂移会让扩展在一个平台完全不工作 ----
t.ok("B9 content_scripts 一致",
  JSON.stringify(chrome.content_scripts) === JSON.stringify(firefox.content_scripts),
  {
    chrome: (chrome.content_scripts || []).map((c) => c.js),
    firefox: (firefox.content_scripts || []).map((c) => c.js)
  });

t.ok("B9 manifest_version 一致", chrome.manifest_version === firefox.manifest_version,
  { chrome: chrome.manifest_version, firefox: firefox.manifest_version });

// ---- 后台脚本：新增源文件必须两边都登记 ----
// 这条正是 O8 引入 translate-core.js 时踩到的点：Chrome 用 service_worker + importScripts，
// Firefox 用 scripts 数组显式加载，漏登记会导致 Firefox 侧 "translate-core 未加载"。
{
  const chromeWorker = chrome.background && chrome.background.service_worker;
  const ffScripts = (firefox.background && firefox.background.scripts) || [];
  t.ok("B9 两份 manifest 都声明了后台入口", Boolean(chromeWorker) && ffScripts.length > 0,
    { chromeWorker, ffScripts });
  t.ok("B9 新增源文件已登记到 Firefox scripts（否则事件页拿不到）",
    ffScripts.includes("src/background.js"), ffScripts);
  // translate-core.js 是 background.js 的依赖，Firefox 事件页靠 scripts 数组加载，
  // 必须在数组里且排在前面。**不能用 "if (存在才检查)" 的写法** —— 那样"被删掉"
  // 反而会让断言消失（本轮故障注入就抓到了这个漏洞）。
  {
    const coreIdx = ffScripts.indexOf("src/translate-core.js");
    const bgIdx = ffScripts.indexOf("src/background.js");
    t.ok("B9 translate-core.js 必须登记在 Firefox scripts 里", coreIdx !== -1, ffScripts);
    t.ok("B9 translate-core.js 排在 background.js 之前（依赖顺序）",
      coreIdx !== -1 && bgIdx !== -1 && coreIdx < bgIdx, { coreIdx, bgIdx });
    // 反向校验：src/ 下的每个 .js 都应在某处被声明，避免新增文件忘了登记
    const declared = new Set();
    for (const cs of chrome.content_scripts || []) for (const f of cs.js || []) declared.add(f);
    for (const f of ffScripts) declared.add(f);
    if (chromeWorker) declared.add("src/" + path.basename(chromeWorker));
    const srcFiles = fs.readdirSync(path.join(root, "src")).filter((f) => f.endsWith(".js"));
    const undeclared = srcFiles.filter((f) => !declared.has("src/" + f));
    t.ok("B9 src/ 下每个 .js 都已登记进 manifest（防新增文件静默漏载）",
      undeclared.length === 0, undeclared);
  }
}

// ---- 图标：缺失会导致商店审核失败 ----
t.ok("B9 icons 一致", JSON.stringify(chrome.icons) === JSON.stringify(firefox.icons),
  { chrome: chrome.icons, firefox: firefox.icons });

// ---- 打包清单：build.ps1 的 payload 必须覆盖所有运行时目录 ----
// 防的是"新增了 src/xxx.js 但构建时没被复制进去"这类静默漏包。
{
  const build = fs.readFileSync(path.join(root, "build.ps1"), "utf8");
  const payloadMatch = build.match(/\$payload\s*=\s*@\(([^)]*)\)/);
  t.ok("B9 能解析 build.ps1 的打包清单", Boolean(payloadMatch), null);
  if (payloadMatch) {
    const items = payloadMatch[1].split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
    t.ok("B9 打包清单含 src 目录（新增源文件会自动随包）",
      items.includes("src"), items);
  }
}

// ---- 权限 vs 代码实际需求（跨维度断言）----
// 前面所有断言都只比对"两份 manifest 之间是否一致"。但两份文件完全可能**一起错**：
// 都漏了某个必需权限，一致性检查依旧全绿。本组改从源码反推实际会用到的域名，
// 断言它们确实落在 manifest 的权限覆盖内 —— 这是唯一能发现"集体遗漏"的角度。
{
  const srcDir = path.join(root, "src");
  const srcFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith(".js"));
  const source = srcFiles.map((f) => fs.readFileSync(path.join(srcDir, f), "utf8")).join("\n");

  // 提取代码里出现的 https 域名（排除注释里的示例占位符）
  const withoutComments = source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
  const hosts = new Set();
  for (const m of withoutComments.matchAll(/https:\/\/([a-zA-Z0-9.-]+\.[a-z]{2,})/g)) {
    hosts.add(m[1]);
  }

  // 关键语义区分（这条断言的牙齿所在）：
  //   代码里硬编码的域名 = 内置引擎，必须**开箱可用**，不得依赖用户授权，
  //   因此只认 host_permissions（安装即授予），**不认** optional_host_permissions。
  //   optional 的通配符只为"运行时由用户配置的端点"而存在，那类域名不在代码里。
  //   若把 optional 也算作覆盖，通配符会让本判据恒真、彻底失效
  //   （已实测：注入未声明域名后断言仍全绿）。
  const covered = new Set();
  for (const pat of chrome.host_permissions || []) {
    const m = String(pat).match(/^https:\/\/([^/]+)\/\*$/);
    if (!m) continue;
    if (m[1] === "*") { covered.add("*"); continue; }
    if (m[1].startsWith("*.")) covered.add(m[1].slice(2));
    covered.add(m[1]);
  }

  const wildcard = covered.has("*");
  const uncovered = [...hosts].filter((h) => {
    if (wildcard) return false;
    if (covered.has(h)) return false;
    // 支持子域通配：声明 *.example.com 时 a.example.com 视为已覆盖
    return ![...covered].some((c) => h.endsWith("." + c));
  });

  t.ok("B9 代码中硬编码的每个外域都在 host_permissions 覆盖内（不依赖用户授权）",
    uncovered.length === 0,
    { declared: [...covered], used: [...hosts], uncovered });

  // 反向：声明的必需权限都应有代码在用，避免残留无用权限面
  const requiredHosts = (chrome.host_permissions || [])
    .map((p) => String(p).match(/^https:\/\/([^/]+)\/\*$/))
    .filter(Boolean)
    .map((m) => m[1])
    .filter((h) => h !== "*" && !h.endsWith("disneyplus.com"));
  const unused = requiredHosts.filter((h) => ![...hosts].some((u) => u === h || u.endsWith("." + h)));
  t.ok("B9 必需权限无多余项（声明的外域都确有代码在用）",
    unused.length === 0, { requiredHosts, unused });
}

process.exit(t.report() ? 0 : 1);
