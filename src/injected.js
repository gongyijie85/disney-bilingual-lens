// injected.js — MAIN world 注入脚本（document_start，先于播放器执行）
// 职责：hook fetch / XHR 捕获 .m3u8，并从 Disney MAIN-world
// mediaPlayer API 转发精确整集播放时钟给隔离 world。
(function () {
  "use strict";
  if (window.__disneyBilingualLensHooked) return;
  window.__disneyBilingualLensHooked = true;

  const CHANNEL = "disney-bilingual-lens:v2";
  const M3U8_RE = /\.m3u8(?:$|[?#])/i;
  const reported = new Set();

  function report(rawUrl) {
    let url = String(rawUrl || "");
    if (!url || url.startsWith("blob:") || url.startsWith("data:")) return;
    if (!M3U8_RE.test(url)) return;
    // 去掉签名 query 作为去重键，避免同一路径反复上报
    const key = url.split("?")[0];
    if (reported.has(key)) return;
    reported.add(key);
    try {
      window.postMessage({ channel: CHANNEL, sender: "injected", type: "m3u8", url }, "*");
    } catch (_) {}
    // 上报数量保留上限，防止长会话内存增长
    if (reported.size > 400) {
      const first = reported.values().next().value;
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
        if (url) report(url);
      } catch (_) {}
      return p;
    };
  }

  // ---- hook XHR ----
  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { report(url); } catch (_) {}
    return originalOpen.apply(this, arguments);
  };

  // ---- 兜底：扫描 performance 资源时间线（播放器若在主线程之外发起请求，
  //      主线程 performance 记不到 worker 内请求，但 DOM 导航与部分预加载仍可见）----
  function scanPerformance() {
    try {
      const entries = performance.getEntriesByType("resource");
      for (const e of entries) {
        if (M3U8_RE.test(e.name)) report(e.name);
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
  function playerClockFrame() {
    reportPlayerTime();
    requestAnimationFrame(playerClockFrame);
  }
  requestAnimationFrame(playerClockFrame);
  setInterval(reportPlayerTime, 500);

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
    for (const url of reported) {
      try {
        window.postMessage({ channel: CHANNEL, sender: "injected", type: "m3u8", url }, "*");
      } catch (_) {}
    }
  });
})();
