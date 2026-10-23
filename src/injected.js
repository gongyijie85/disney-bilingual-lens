// injected.js — MAIN world 注入脚本（document_start，先于播放器执行）
// 职责：hook fetch / XHR 捕获 .m3u8，并从 Disney MAIN-world
// mediaPlayer API 转发精确整集播放时钟给隔离 world。
(function () {
  "use strict";
  if (window.__disneyBilingualLensHooked) return;
  window.__disneyBilingualLensHooked = true;

  const CHANNEL = "disney-bilingual-lens:v2";
  const M3U8_RE = /\.m3u8(?:$|[?#])/i;
  const reported = new Map(); // path -> latest complete URL and captured body
  const latestRequests = new Map();

  function recordRequest(url) {
    const key = String(url).split("?")[0];
    const request = { key, url, startedAt: performance.now() };
    latestRequests.set(key, request);
    if (latestRequests.size > 400) latestRequests.delete(latestRequests.keys().next().value);
    return request;
  }

  function report(rawUrl, text, request) {
    // 按发起顺序认定新旧，防止旧签名的慢响应覆盖已完成的新签名。
    if (request && latestRequests.get(request.key) !== request) return;
    let url = String(rawUrl || "");
    if (!url || url.startsWith("blob:") || url.startsWith("data:")) return;
    if (!M3U8_RE.test(url)) return;
    // 按路径限量，但保留签名；续签 URL 或新正文不能被旧记录吞掉。
    const key = url.split("?")[0];
    const previous = reported.get(key);
    if (previous && previous.url === url && (text === undefined || previous.text === text)) return;
    const entry = { url, text: typeof text === "string" ? text : undefined };
    reported.set(key, entry);
    try {
      window.postMessage({ channel: CHANNEL, sender: "injected", type: "m3u8", ...entry }, "*");
    } catch (_) {}
    // 上报数量保留上限，防止长会话内存增长
    if (reported.size > 400) {
      const first = reported.keys().next().value;
      reported.delete(first);
    }
  }

  // ---- hook fetch ----
  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function (...args) {
      const p = originalFetch.apply(this, args);
      try {
        const input = args[0];
        const url =
          typeof input === "string" ? input :
          input && typeof input.url === "string" ? input.url : "";
        if (M3U8_RE.test(url)) {
          const request = recordRequest(url);
          // 读取副本，原 Promise/Response 原样交还播放器。优先复用已成功的
          // 请求，避免独立重拉丢失播放器请求的签名或跨域语义。
          p.then(async (response) => {
            try {
              if (!response.ok) { report(url, undefined, request); return; }
              const text = await response.clone().text();
              report(response.url || url, text, request);
            } catch (_) { report(url, undefined, request); }
          }, () => report(url, undefined, request));
        }
      } catch (_) {}
      return p;
    };
  }

  // ---- hook XHR ----
  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      if (M3U8_RE.test(String(url))) {
        const request = recordRequest(String(url));
        this.addEventListener("load", () => {
          try {
            const text = this.status >= 200 && this.status < 300 &&
              (!this.responseType || this.responseType === "text") ? this.responseText : undefined;
            report(this.responseURL || url, text, request);
          } catch (_) { report(url, undefined, request); }
        }, { once: true });
        this.addEventListener("error", () => report(url, undefined, request), { once: true });
      }
    } catch (_) { report(url); }
    return originalOpen.apply(this, arguments);
  };

  // ---- 兜底：扫描 performance 资源时间线（播放器若在主线程之外发起请求，
  //      主线程 performance 记不到 worker 内请求，但 DOM 导航与部分预加载仍可见）----
  function scanPerformance() {
    try {
      const entries = performance.getEntriesByType("resource");
      const latest = new Map();
      for (const e of entries) {
        if (M3U8_RE.test(e.name)) latest.set(e.name.split("?")[0], e);
      }
      for (const [key, entry] of latest) {
        const url = entry.name;
        const request = latestRequests.get(key);
        if (request && request.url !== url) {
          if (!Number.isFinite(entry.startTime) || entry.startTime <= request.startedAt) continue;
          // 播放器可以将续签请求转到 worker；新资源仍由兜底路径接管。
          latestRequests.set(key, { key, url, startedAt: entry.startTime });
        }
        // 已捕获的正文优先于 performance 的历史 URL-only 记录。
        const captured = reported.get(key);
        if (captured?.url !== url || !captured.text) report(url);
      }
    } catch (_) {}
  }
  setTimeout(scanPerformance, 1000);
  setInterval(scanPerformance, 4000);

  // Disney's <video>.currentTime is relative to the current blob/media period
  // and can reset after a seek. The page player exposes the canonical episode
  // playhead in milliseconds. This is the same stable API used by KoalaSync.
  let lastPlayerPosition = null;
  let lastPlayerDuration = null;
  let lastPlayerReportAt = 0;
  function reportPlayerTime() {
    try {
      const playerElement = document.querySelector("disney-web-player");
      const info = playerElement?.mediaPlayer?.timeline?.info;
      const positionMs = info?.playheadPositionMs;
      const durationMs = info?.programDurationMs;
      if (!Number.isFinite(positionMs) || !Number.isFinite(durationMs) || durationMs <= 0) return;
      const position = Math.max(0, Math.min(durationMs, positionMs)) / 1000;
      const now = performance.now();
      // During playback, forward every native playhead change. While paused or
      // throttled, repeat twice per second so the isolated-world sample stays
      // fresh without flooding the message channel.
      if (position === lastPlayerPosition && durationMs === lastPlayerDuration && now - lastPlayerReportAt < 500) return;
      lastPlayerPosition = position;
      lastPlayerDuration = durationMs;
      lastPlayerReportAt = now;
      window.postMessage({
        channel: CHANNEL,
        sender: "injected",
        type: "player-time",
        position,
        duration: durationMs / 1000
      }, "*");
    } catch (_) {}
  }
  let frameLoopRunning = false;
  function playerClockFrame() {
    // 页面不可见时不注册下一帧：rAF 在后台标签页本就几乎不触发，但显式停掉
    // 可以避免"恢复可见瞬间排队回调集中爆发"，也让意图可读。
    // 注意不能连 500ms 的 setInterval 一起停（见下），否则恢复时时钟会残留旧值。
    if (document.hidden) { frameLoopRunning = false; return; }
    reportPlayerTime();
    requestAnimationFrame(playerClockFrame);
  }
  frameLoopRunning = true;
  requestAnimationFrame(playerClockFrame);
  // setInterval 保持 500ms 常驻：这是"用户切回页面时立刻拿到新鲜 playhead"的保证。
  // 5 分钟一集的量级下这点开销可忽略，而停掉它会让恢复可见后的首帧显示旧字幕。
  setInterval(reportPlayerTime, 500);

  // 恢复可见时重新拉起 rAF 循环（hidden 期间它已自行退出，不会自动回来）
  try {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !frameLoopRunning) {
        frameLoopRunning = true;
        requestAnimationFrame(playerClockFrame);
      }
    });
  } catch (_) {}

  // ---- 通知隔离 world：MAIN 侧已就绪（隔离 world 收到后回发设置）----
  try {
    window.postMessage({ channel: CHANNEL, sender: "injected", type: "ready" }, "*");
  } catch (_) {}

  // ---- SPA 导航后隔离 world 重新注入时，重发历史清单 URL ----
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.sender !== "content" || msg.type !== "hello") return;
    reportPlayerTime();
    for (const entry of reported.values()) {
      try {
        window.postMessage({ channel: CHANNEL, sender: "injected", type: "m3u8", ...entry }, "*");
      } catch (_) {}
    }
  });
})();
