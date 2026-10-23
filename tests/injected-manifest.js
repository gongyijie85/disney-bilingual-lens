"use strict";
// MAIN-world 请求 hook 必须保留播放器的原 Promise/Response，只读响应副本。
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { create } = require("./assert.js");

const t = create("injected-manifest");
const SRC = process.env.DBL_SRC || path.join(__dirname, "..", "src");
const CHANNEL = "disney-bilingual-lens:v2";
const MASTER = "#EXTM3U\n#EXT-X-VERSION:6\n";

function install() {
  const messages = [];
  const fetches = [];
  let messageHandler;
  let nextResponse;
  let originalPromise;
  let originalBodyReads = 0;
  let clones = 0;
  let cloneBodyReads = 0;
  let resourceUrls = [];
  let performanceScan;
  class XHR {
    constructor() { this.listeners = {}; this.status = 200; this.responseType = ""; this.responseText = MASTER; }
    open(_method, url) { this.responseURL = String(url); }
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
    dispatch(type) { for (const listener of this.listeners[type] || []) listener.call(this, { target: this }); }
  }
  const window = {
    location: { href: "https://www.disneyplus.com/play/test" },
    fetch(...args) { fetches.push(args); originalPromise = Promise.resolve(nextResponse); return originalPromise; },
    postMessage(message) { messages.push(message); },
    addEventListener(type, handler) { if (type === "message") messageHandler = handler; }
  };
  const context = vm.createContext({
    window, document: { hidden: false, querySelector: () => null, addEventListener() {} },
    XMLHttpRequest: XHR, URL, Promise, Map, Set,
    performance: { now: () => 0, getEntriesByType: () => resourceUrls.map(resource => typeof resource === "string" ? { name: resource } : resource) },
    setTimeout() {}, setInterval(fn, ms) { if (ms === 4000) performanceScan = fn; }, requestAnimationFrame() {}
  });
  vm.runInContext(fs.readFileSync(path.join(SRC, "injected.js"), "utf8"), context);
  return {
    messages, fetches, XHR,
    response(url, body = MASTER) {
      nextResponse = {
        ok: true, status: 200, url,
        text: async () => { originalBodyReads++; return body; },
        clone() { clones++; return { text: async () => { cloneBodyReads++; return body; } }; }
      };
      return nextResponse;
    },
    fetch(input, init) { return window.fetch(input, init); },
    originalPromise: () => originalPromise,
    counters: () => ({ originalBodyReads, clones, cloneBodyReads }),
    scanPerformance(urls) { resourceUrls = urls; performanceScan(); },
    hello() { messageHandler({ source: window, data: { channel: CHANNEL, sender: "content", type: "hello" } }); },
    async settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
  };
}

(async () => {
  const h = install();
  const first = "https://cdn.test/master.m3u8?token=first";
  const original = h.response(first);
  const resultPromise = h.fetch(first, { credentials: "omit" });
  t.ok("fetch hook 返回原请求 Promise", resultPromise === h.originalPromise(), {});
  t.ok("fetch hook 保留原 Response", await resultPromise === original, {});
  await h.settle();
  t.ok("成功 m3u8 的 clone.text 正文透传给隔离 world", h.messages.some(m => m.type === "m3u8" && m.url === first && m.text === MASTER), h.messages);
  t.ok("读取响应副本且不消耗播放器原响应体", h.counters().clones === 1 && h.counters().cloneBodyReads === 1 && h.counters().originalBodyReads === 0, h.counters());

  const renewed = "https://cdn.test/master.m3u8?token=renewed";
  const renewedText = MASTER + "#EXT-X-INDEPENDENT-SEGMENTS\n";
  h.response(renewed, renewedText);
  h.fetch(renewed);
  await h.settle();
  t.ok("同 path 新签名成功响应仍会透传", h.messages.some(m => m.type === "m3u8" && m.url === renewed && m.text === renewedText), h.messages);
  h.messages.length = 0;
  h.hello();
  t.ok("hello 重放最新完整签名 URL 和已捕获正文", h.messages.some(m => m.type === "m3u8" && m.url === renewed && m.text === renewedText), h.messages);
  t.ok("hello 不重放已失效的旧签名或去签名裸 URL", !h.messages.some(m => m.type === "m3u8" && m.url !== renewed), h.messages);

  h.messages.length = 0;
  h.scanPerformance([first, renewed]);
  t.ok("历史资源扫描不再次上报同 path 已失效旧签名", !h.messages.some(m => m.type === "m3u8" && m.url === first), h.messages);
  h.messages.length = 0;
  h.hello();
  t.ok("历史资源扫描不抹掉最新签名已捕获的正文", h.messages.some(m => m.type === "m3u8" && m.url === renewed && m.text === renewedText), h.messages);

  const xhr = new h.XHR();
  const xhrUrl = "https://cdn.test/xhr.m3u8?token=xhr";
  xhr.open("GET", xhrUrl);
  xhr.dispatch("load");
  t.ok("XHR load 透传已成功加载的 responseText", h.messages.some(m => m.type === "m3u8" && m.url === xhrUrl && m.text === MASTER), h.messages);

  const before = h.counters();
  h.response("https://cdn.test/not-a-manifest.json", "{}");
  h.fetch("https://cdn.test/not-a-manifest.json");
  await h.settle();
  t.ok("非 m3u8 请求不 clone 或读取响应体", h.counters().clones === before.clones && h.counters().cloneBodyReads === before.cloneBodyReads && h.counters().originalBodyReads === before.originalBodyReads, h.counters());

  const race = install();
  let finishOldBody;
  const delayedResponse = race.response(first);
  delayedResponse.clone = () => ({ text: () => new Promise(resolve => { finishOldBody = resolve; }) });
  race.fetch(first);
  await race.settle();
  race.response(renewed, renewedText);
  race.fetch(renewed);
  await race.settle();
  finishOldBody(MASTER);
  await race.settle();
  race.messages.length = 0;
  race.hello();
  t.ok("旧响应正文晚到时不覆盖后发请求的最新签名和正文", race.messages.some(m => m.type === "m3u8" && m.url === renewed && m.text === renewedText) && !race.messages.some(m => m.type === "m3u8" && m.url === first), race.messages);

  const worker = install();
  worker.response(first);
  worker.fetch(first);
  await worker.settle();
  const workerRenewed = "https://cdn.test/master.m3u8?token=worker-renewed";
  worker.scanPerformance([{ name: workerRenewed, startTime: 10 }]);
  worker.messages.length = 0;
  worker.hello();
  t.ok("更晚的 performance-only 续签可接管并重放新完整 URL", worker.messages.some(m => m.type === "m3u8" && m.url === workerRenewed) && !worker.messages.some(m => m.type === "m3u8" && m.url === first), worker.messages);
  process.exit(t.report() ? 0 : 1);
})().catch(error => { console.error(error); process.exit(1); });
