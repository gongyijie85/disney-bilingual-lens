"use strict";
// 真机剖析入口：node tests/run-profiling.js [--json out.json]
//
// 用真实 Chromium/Edge 跑 tests/profiling.html，读回实测指标。
// 与 tests/run.js 的关系：run.js 是**断言门**（必须绿），本脚本是**测量工具**
// （输出数字供人读与写进报告），默认不阻断 CI——真机计时抖动大，做门会误报。
//
// 为什么必须有这个脚本：优化方案 §四列出的"未验证（推断）"里，O2/O4/O5 的收益
// 全是 Node 侧推得或调用点计数得出的。Node 的 JIT 与 Chromium 不同，且真实页面
// 还有布局重算（字幕盒 fit-content + flex），这部分只有真机能测。

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FIXTURE = path.join(__dirname, "profiling.html");
const BROWSERS = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "google-chrome", "chromium"
].filter(Boolean);

function findBrowser() {
  for (const b of BROWSERS) {
    if (b.includes("/") || b.includes("\\")) { if (fs.existsSync(b)) return b; continue; }
    try { execFileSync(b, ["--version"], { stdio: "ignore", timeout: 15000 }); return b; } catch (_) {}
  }
  return null;
}

const browser = findBrowser();
if (!browser) {
  console.log("未找到 Chromium / Edge，无法做真机剖析。");
  console.log("可设 CHROME_PATH 指定浏览器路径。");
  process.exit(2);
}

console.log("浏览器: " + browser);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "dblens-prof-"));
let html;
try {
  html = execFileSync(browser, [
    "--headless=new", "--disable-gpu", "--no-sandbox",
    "--user-data-dir=" + profile,
    "--virtual-time-budget=60000",
    "--dump-dom",
    "file:///" + FIXTURE.replace(/\\/g, "/")
  ], { encoding: "utf8", timeout: 180000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
} catch (e) {
  console.error("浏览器执行异常: " + (e.message || e));
  process.exit(1);
} finally {
  fs.rmSync(profile, { recursive: true, force: true });
}

// 用 lastIndexOf 定位：文件顶部有 HTML 注释里也写了 <pre id="report">，
// 贪婪/首次匹配会命中注释而非真实结果块。
const open = html.lastIndexOf('<pre id="report">');
const close = html.indexOf("</pre>", open);
if (open === -1 || close === -1) { console.error("未找到剖析输出（脚本可能提前抛错）"); process.exit(1); }
const m = [html.slice(open, close + 6)];
const decoded = html.slice(open + '<pre id="report">'.length, close)
  .replace(/&quot;/g, '"').replace(/&amp;/g, "&")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">");

let r;
try { r = JSON.parse(decoded); } catch (e) {
  console.error("剖析输出不是 JSON: " + e.message);
  console.error(decoded.slice(0, 500));
  process.exit(1);
}

const k = r.metrics || {};
console.log("\n===== 真机实测指标 =====");
console.log("  一集 450 段（每段 40 cues，共 " + k.cueCount + " cues）");
console.log("    全量 dedupeCues : " + k.dedupeFullMs + " ms");
console.log("    增量 mergeCues  : " + k.mergeIncrementalMs + " ms");
console.log("    加速比          : " + k.mergeSpeedup + "x");
console.log("  窗口裁剪（900 步 ≈ 连看两集）");
console.log("    峰值 cue 数     : " + k.windowMaxCues + "（无裁剪将累积 18000）");
console.log("    总耗时          : " + k.windowRunMs + " ms");
console.log("  渲染守卫（6000 帧 = 100s @60fps，含强制布局）");
console.log("    无守卫          : " + k.renderNoGuardMs + " ms");
console.log("    有守卫          : " + k.renderGuardedMs + " ms");
console.log("    加速比          : " + k.renderSpeedup + "x");
console.log("  pickVideo（4000 次查询，1500+ 干扰节点）");
console.log("    querySelectorAll: " + k.querySelectorAllMs + " ms  → 折算 " + k.queryMsPerSecondNoCache + " ms/s（360 次/s）");
console.log("    缓存引用        : " + k.cachedRefMs + " ms  → 折算 " + k.queryMsPerSecondCached + " ms/s");
console.log("    加速比          : " + k.querySpeedup + "x");

console.log("\n===== 断言 =====");
for (const p of r.pass || []) console.log("  ok    " + p);
for (const f of r.fail || []) console.log("  FAIL  " + f);

const jsonArg = process.argv.indexOf("--json");
if (jsonArg !== -1 && process.argv[jsonArg + 1]) {
  fs.writeFileSync(process.argv[jsonArg + 1], JSON.stringify(r, null, 2), "utf8");
  console.log("\n指标已写入 " + process.argv[jsonArg + 1]);
}

console.log("\n" + ((r.fail || []).length ? "存在失败项" : "全部通过"));
process.exit((r.fail || []).length ? 1 : 0);
