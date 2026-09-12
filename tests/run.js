"use strict";
// 统一测试入口：node tests/run.js
//
// 三个 Node 用例用桩驱动真实源码；DOM 用例交给 headless Chromium 跑
// tests/render-guard.html 并读回 <html data-result>。选这条路是为了保住
// 本仓库零依赖、无构建步骤的身份——不为此引入 puppeteer/playwright。
//
// CI 上找不到浏览器就直接失败：跳过等于没测。

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const NODE_SUITES = ["test-core.js", "tests/settings-and-retry.js", "tests/segment-backoff.js"];
const FIXTURE = path.join(__dirname, "render-guard.html");

const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe"
].filter(Boolean);

function findBrowser() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 15000 });
      return candidate;
    } catch (_) { /* 换下一个 */ }
  }
  return null;
}

function runNodeSuite(file) {
  process.stdout.write("\n▶ " + file + "\n");
  const started = Date.now();
  let okResult = true;
  try {
    execFileSync(process.execPath, [path.join(ROOT, file)], { stdio: "inherit", cwd: ROOT });
  } catch (_) {
    okResult = false;
  }
  // 断言上界是按退避窗口（2s / 4s）推导的，所以耗时本身就是判读依据：
  // CI 上若逼近时限，红的可能是计时而不是逻辑。
  console.log(`  ⏱ ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return okResult;
}

function runDomSuite() {
  process.stdout.write("\n▶ tests/render-guard.html\n");
  const browser = findBrowser();
  if (!browser) {
    console.log("  未找到 Chromium / Edge 浏览器");
    if (process.env.DBL_ALLOW_NO_BROWSER === "1") { console.log("  SKIPPED（DBL_ALLOW_NO_BROWSER=1）"); return true; }
    console.log('  FAIL  CI 里静默跳过等于没测，故判失败');
    return false;
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "dblens-qa-"));
  try {
    const html = execFileSync(browser, [
      "--headless=new", "--disable-gpu", "--no-sandbox",
      "--user-data-dir=" + profile,
      "--virtual-time-budget=8000",
      "--dump-dom",
      "file:///" + FIXTURE.replace(/\\/g, "/")
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

    if (!/data-result="(pass|fail)"/.test(html)) {
      console.log("  FAIL  页面无判定结果（脚本可能提前抛错）");
      return false;
    }
    const match = html.match(/<pre id="report">([\s\S]*?)<\/pre>/);
    if (match) {
      try {
        const r = JSON.parse(match[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'));
        for (const f of r.fail) console.log("  FAIL  " + f);
        for (const p of r.pass) console.log("  ok    " + p);
        console.log("  render-guard: " + r.pass.length + " passed, " + r.fail.length + " failed");
      } catch (e) {
        console.log("  FAIL  无法解析用例报告: " + e.message);
        return false;
      }
    }
    return /data-result="pass"/.test(html);
  } catch (e) {
    console.log("  FAIL  浏览器执行异常: " + (e.message || e));
    return false;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

const failures = [];
for (const suite of NODE_SUITES) if (!runNodeSuite(suite)) failures.push(suite);
if (!runDomSuite()) failures.push("tests/render-guard.html");

console.log("\n" + "=".repeat(52));
if (failures.length) {
  console.log("测试失败: " + failures.join(", "));
  process.exit(1);
}
console.log("全部通过");
