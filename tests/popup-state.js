"use strict";
// 用真实 popup HTML/JS 跑 Chromium DOM，保留 range 原生的越界截断行为。
// 简单 value 桩不会截断，无法发现「改其他设置把保存偏移覆盖」的回归。
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { create } = require("./assert.js");

const ROOT = path.join(__dirname, "..");
const t = create("popup-state");
const candidates = [
  process.env.CHROME_PATH,
  "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe"
].filter(Boolean);

function findBrowser() {
  for (const candidate of candidates) {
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

function installChrome() {
  window.__popupTest = { writes: [], listener: null };
  window.chrome = {
    storage: {
      sync: {
        get: async (defaults) => typeof defaults === "object" ? { ...defaults, subOffset: 30 } : {},
        set: async (settings) => window.__popupTest.writes.push(settings)
      },
      local: { get: async () => ({}), remove: async () => {} },
      onChanged: { addListener: (listener) => { window.__popupTest.listener = listener; } }
    }
  };
}

async function checkPopup() {
  const result = { pass: [], fail: [] };
  const ok = (label, condition, evidence) => {
    (condition ? result.pass : result.fail).push(label + (condition ? "" : " → " + JSON.stringify(evidence)));
  };
  try {
    // 让 popup 初始化的 storage Promise 先完成，校验真实表单读写链路。
    await Promise.resolve();
    const offset = document.getElementById("subOffset");
    const mode = document.getElementById("mode");
    const fontSize = document.getElementById("fontSize");
    const detail = document.getElementById("statusDetail");
    const output = document.getElementById("subOffsetValue");
    ok("初始化读取已保存 +30s，原生 range 不得截断", Number(offset.value) === 30, offset.value);
    ok("初始化偏移标签保留 +30.0s", output.textContent === "+30.0s", output.textContent);

    for (const savedOffset of [-30, -22.5, 22.5, 30]) {
      setForm({ enabled: true, mode: "auto", subOffset: savedOffset });
      ok("保存偏移 " + savedOffset + "s 可由真实 range 表示", Number(offset.value) === savedOffset, offset.value);
      mode.value = "official";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
      let written = window.__popupTest.writes.at(-1);
      ok("改模式时保留已保存 " + savedOffset + "s", written.subOffset === savedOffset && written.mode === "official", written);
      fontSize.value = "28";
      fontSize.dispatchEvent(new Event("input", { bubbles: true }));
      written = window.__popupTest.writes.at(-1);
      ok("改字号时保留已保存 " + savedOffset + "s", written.subOffset === savedOffset && written.fontSize === 28, written);
    }

    const sendStatus = (status) => window.__popupTest.listener({
      dblensStatus: { newValue: { phase: "official-ready", updatedAt: Date.now(), ...status } }
    }, "local");
    sendStatus({ clockSource: "player-api", globalTime: 906, videoTime: 21 });
    ok("播放器 API 时钟展示整集 15:06", detail.textContent.includes("player-api") && detail.textContent.includes("整集 15:06") && !detail.textContent.includes("0:21"), detail.textContent);
    sendStatus({ clockSource: "timeline", globalTime: 3661, videoTime: 7 });
    ok("进度条时钟也展示整集时间并保留来源", detail.textContent.includes("timeline") && detail.textContent.includes("整集 61:01"), detail.textContent);
    sendStatus({ clockSource: "player-api", globalTime: 0, videoTime: 21 });
    ok("整集时间 0 是有效时钟，不误降级", detail.textContent.includes("整集 0:00"), detail.textContent);
    for (const globalTime of [undefined, null, NaN]) {
      sendStatus({ clockSource: "player-api", globalTime, videoTime: 21 });
      ok("整集时间不可用时明确展示 video 分段 0:21（" + String(globalTime) + "）", detail.textContent.includes("video") && detail.textContent.includes("分段 0:21") && !detail.textContent.includes("整集"), detail.textContent);
    }
    sendStatus({ clockSource: "video" });
    ok("缺少有效时钟时显示分段 --:--", detail.textContent.includes("分段 --:--"), detail.textContent);
  } catch (error) {
    result.fail.push("弹窗测试异常: " + error.message);
  }
  const report = document.createElement("pre");
  report.id = "popupReport";
  report.textContent = JSON.stringify(result);
  document.body.appendChild(report);
  document.documentElement.setAttribute("data-popup-result", result.fail.length ? "fail" : "pass");
}

const browser = findBrowser();
if (!browser) {
  t.ok("真实 DOM 回归必须找到 Chromium / Edge", false);
  process.exit(t.report() ? 0 : 1);
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dblens-popup-"));
try {
  const source = fs.readFileSync(path.join(ROOT, "popup/popup.html"), "utf8");
  const base = pathToFileURL(path.join(ROOT, "popup/")).href;
  const fixture = source.replace("</head>", '<base href="' + base + '"><script>(' + installChrome.toString() + ')();</script></head>')
    .replace("</body>", "<script>(" + checkPopup.toString() + ")();</script></body>");
  const fixturePath = path.join(temp, "popup-state.html");
  fs.writeFileSync(fixturePath, fixture);
  const html = execFileSync(browser, [
    "--headless=new", "--disable-gpu", "--no-sandbox",
    "--user-data-dir=" + path.join(temp, "profile"),
    "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(fixturePath).href
  ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const match = html.match(/<pre id="popupReport">([\s\S]*?)<\/pre>/);
  t.ok("真实弹窗脚本完成 DOM 回归", Boolean(match), html.slice(-700));
  if (match) {
    const result = JSON.parse(match[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'));
    for (const label of result.pass) t.ok(label, true);
    for (const label of result.fail) t.ok(label, false);
  }
} catch (error) {
  t.ok("浏览器运行弹窗回归", false, error.message);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exit(t.report() ? 0 : 1);
