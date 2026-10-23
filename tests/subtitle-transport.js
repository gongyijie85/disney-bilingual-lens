"use strict";
// 字幕发现的请求层回归：真实 content.js 在独立 vm 中运行，不模拟其私有函数。
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { create } = require("./assert.js");

const t = create("subtitle-transport");
const SRC = process.env.DBL_SRC || path.join(__dirname, "..", "src");
const CHANNEL = "disney-bilingual-lens:v2";
const MASTER_URL = "https://cdn.test/master.m3u8?token=first";
const MASTER = "#EXTM3U\n" +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="English [CC]",LANGUAGE=en,URI="https://cdn.test/en/media.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="简体中文",LANGUAGE=zh-Hans,URI="https://cdn.test/zh/media.m3u8"\n';
const MEDIA = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\nseg0.vtt\n#EXT-X-ENDLIST\n";
const VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello there\n";

function response(text) {
  return { ok: true, status: 200, text: async () => text };
}

function element(tagName, extra) {
  const el = Object.assign({
    nodeType: 1, tagName, children: [], shadowRoot: null, isConnected: true,
    getAttribute: () => null, addEventListener() {}, removeEventListener() {}
  }, extra);
  el.querySelectorAll = (selector) => {
    const found = [];
    function visit(node) {
      for (const child of node.children || []) {
        if (selector === "*" || selector === "video" && child.tagName === "VIDEO") found.push(child);
        visit(child);
      }
    }
    visit(el);
    return found;
  };
  el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
  return el;
}

function video(extra) {
  return element("VIDEO", Object.assign({
    currentTime: 2.5, readyState: 4, paused: false, seeking: false,
    playbackRate: 1, duration: 600, clientWidth: 1280, clientHeight: 720, textTracks: []
  }, extra));
}

function install(options = {}) {
  let now = 1000000;
  let messageHandler;
  let keydownHandler;
  let storageHandler;
  let nextTimer = 1;
  const requests = [];
  const intervals = new Map();
  const timeouts = new Map();
  const captions = [];
  const store = {};
  const mainVideo = options.video || video();
  const body = element("BODY");
  body.children = [mainVideo];
  if (options.shadowVideo) {
    const host = element("PLAYER-HOST");
    host.shadowRoot = element("#DOCUMENT-FRAGMENT");
    host.shadowRoot.nodeType = 11;
    host.shadowRoot.children = [options.shadowVideo];
    body.children.push(host);
  }
  const document = {
    body, documentElement: body, hidden: false, fullscreenElement: null,
    querySelectorAll: selector => body.querySelectorAll(selector),
    querySelector: selector => body.querySelector(selector),
    getElementById: () => null,
    addEventListener(type, fn) { if (type === "keydown") keydownHandler = fn; },
    removeEventListener(type, fn) { if (type === "keydown" && keydownHandler === fn) keydownHandler = null; }
  };
  const ui = {
    apply() {}, setHudState() {}, setHudDetail() {}, showToast() {},
    renderCaption(en, zh) { captions.push({ en, zh }); },
    setHandlers() {}, showCardLoading() {}, showCardResult() {}, hideCard() {}, isCardOpen: false
  };
  const sync = Object.assign({ enabled: true, mode: "auto", chinese: "zh-Hans", hudEnabled: false, subOffset: 0 }, options.sync);
  const window = {
    location: { origin: "https://www.disneyplus.com", href: "https://www.disneyplus.com/play/test" },
    addEventListener(type, fn) { if (type === "message") messageHandler = fn; },
    postMessage() {}
  };
  const context = vm.createContext({
    console, URL, Promise, Map, Set, Date: { now: () => now },
    performance: { now: () => now }, window, location: window.location, document, DBLensUI: ui,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init: init || {} });
      if (options.fetch) return options.fetch(String(url), init || {}, requests);
      return response(String(url).includes("master.m3u8") ? MASTER : String(url).includes(".vtt") ? VTT : MEDIA);
    },
    chrome: {
      runtime: { id: "test", getManifest: () => ({ version: "test" }), onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) },
      storage: {
        sync: { get: async () => sync, set: async () => {} },
        local: { get: async () => store, set: async payload => Object.assign(store, payload) },
        onChanged: { addListener(fn) { storageHandler = fn; } }
      }
    },
    // 保留注册语义，不让后台定时器影响确定性的消息/虚拟时钟断言。
    setTimeout(fn, ms) { const id = nextTimer++; timeouts.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { const id = nextTimer++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); }, requestAnimationFrame: () => 1
  });
  vm.runInContext(fs.readFileSync(path.join(SRC, "core.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(SRC, "content.js"), "utf8"), context);
  return {
    requests,
    captions,
    video: mainVideo,
    advance(ms) { now += ms; },
    tickIntervals(ms) { for (const timer of [...intervals.values()]) if (timer.ms === ms) timer.fn(); },
    tickTimeouts() {
      for (const [id, timer] of [...timeouts]) if (timer.at <= now) { timeouts.delete(id); timer.fn(); }
    },
    pressKey(code) {
      if (keydownHandler) keydownHandler({ code, target: { tagName: "BODY" }, preventDefault() {} });
    },
    async setSync(patch) {
      Object.assign(sync, patch);
      storageHandler({}, "sync");
      await this.settle();
    },
    manifest(url = MASTER_URL, text) {
      messageHandler({ source: window, data: { channel: CHANNEL, sender: "injected", type: "m3u8", url, ...(text === undefined ? {} : { text }) } });
    },
    frame(position = 2.5) {
      messageHandler({ source: window, data: { channel: CHANNEL, sender: "injected", type: "player-time", position, duration: 600 } });
    },
    async settle() {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    },
    async flush() {
      await this.settle();
      this.advance(2100);
      this.frame();
      await this.settle();
      this.advance(2100);
      this.frame();
      await this.settle();
    },
    status: () => store.dblensStatus || {},
    caption: () => captions[captions.length - 1] || { en: "", zh: "" }
  };
}

async function run() {
  const normal = install();
  normal.manifest();
  await normal.flush();
  const crossOrigin = normal.requests.filter(r => new URL(r.url).origin !== "https://www.disneyplus.com");
  t.ok("跨域清单和 VTT 都实际发起请求", crossOrigin.some(r => r.url.includes("master.m3u8")) && crossOrigin.some(r => r.url.includes(".vtt")), crossOrigin);
  t.ok("跨域字幕请求不强制带 Cookie credentials=include", crossOrigin.length > 0 && crossOrigin.every(r => r.init.credentials !== "include"), crossOrigin.map(r => ({ url: r.url, credentials: r.init.credentials })));

  const captured = install({ fetch: async url => {
    if (url === MASTER_URL) throw new Error("已捕获的 master 不应再次请求");
    return response(url.includes(".vtt") ? VTT : MEDIA);
  } });
  captured.manifest(MASTER_URL, MASTER);
  await captured.flush();
  t.ok("MAIN 已给出 master 正文时不再二次抓取 master", !captured.requests.some(r => r.url === MASTER_URL), captured.requests);
  t.ok("MAIN 提供的 master 正文直接发现官方英中轨", /English/.test(captured.status().englishTrack || "") && /简体中文/.test(captured.status().chineseTrack || ""), captured.status());

  const shadow = install({ video: video({ readyState: 0, currentTime: 0 }), shadowVideo: video() });
  await shadow.flush();
  t.ok("顶层未就绪 video 不遮住 shadow DOM 内真实播放器", shadow.status().videoTime === 2.5, shadow.status());

  let failures = 0;
  const retry = install({ fetch: async url => {
    if (url.includes("master.m3u8") && failures++ === 0) throw new TypeError("Failed to fetch");
    return response(url.includes("master.m3u8") ? MASTER : url.includes(".vtt") ? VTT : MEDIA);
  } });
  retry.manifest();
  await retry.settle();
  retry.advance(61000);
  retry.manifest();
  await retry.flush();
  t.ok("暂时失败后同一清单再次上报可重试并恢复字幕轨", retry.requests.filter(r => r.url === MASTER_URL).length === 2 && /English/.test(retry.status().englishTrack || ""), { requests: retry.requests, status: retry.status() });

  let resolveMaster;
  const pending = install({ fetch: url => url.includes("master.m3u8") ? new Promise(resolve => { resolveMaster = resolve; }) : Promise.resolve(response(url.includes(".vtt") ? VTT : MEDIA)) });
  pending.manifest();
  pending.manifest();
  t.ok("同一 URL 在途发现请求仍去重", pending.requests.filter(r => r.url === MASTER_URL).length === 1, pending.requests);
  resolveMaster(response(MASTER));
  await pending.flush();
  pending.manifest();
  await pending.settle();
  t.ok("同一 URL 已成功发现后仍去重", pending.requests.filter(r => r.url === MASTER_URL).length === 1, pending.requests);

  const signed = install({ fetch: async url => response(url.includes("master.m3u8") ? (url.includes("renewed") ? MASTER.replaceAll("/en/", "/en-next/") : MASTER) : url.includes(".vtt") ? VTT : MEDIA) });
  signed.manifest();
  await signed.flush();
  const renewed = "https://cdn.test/master.m3u8?token=renewed";
  signed.manifest(renewed);
  await signed.flush();
  t.ok("同 path 新签名可重新发现并载入新轨道 URL", signed.requests.some(r => r.url === renewed) && signed.requests.some(r => r.url.includes("/en-next/media.m3u8")), signed.requests);

  const automatic = install({ fetch: async () => { throw new TypeError("Failed to fetch"); } });
  automatic.manifest();
  await automatic.settle();
  automatic.advance(1999);
  automatic.tickIntervals(1000);
  await automatic.settle();
  t.ok("自动重试在 2 秒退避到期前不发请求", automatic.requests.length === 1, automatic.requests);
  automatic.advance(1);
  automatic.tickIntervals(1000);
  await automatic.settle();
  t.ok("自动重试定时器在退避到期后发起第二次请求", automatic.requests.length === 2, automatic.requests);
  automatic.advance(3999);
  automatic.tickIntervals(1000);
  await automatic.settle();
  t.ok("第二次失败后的 4 秒退避期内不请求", automatic.requests.length === 2, automatic.requests);
  automatic.advance(1);
  automatic.tickIntervals(1000);
  await automatic.settle();
  automatic.advance(61000);
  automatic.tickIntervals(1000);
  await automatic.settle();
  t.ok("自动发现请求最多尝试三次，之后不按定时器刷请求", automatic.requests.length === 3, automatic.requests);

  let rejectOldFetch;
  const lateBody = install({ fetch: url => url === MASTER_URL
    ? new Promise((_resolve, reject) => { rejectOldFetch = reject; })
    : Promise.resolve(response(url.includes(".vtt") ? VTT : MEDIA)) });
  lateBody.manifest();
  await lateBody.settle();
  lateBody.manifest(MASTER_URL, MASTER);
  await lateBody.flush();
  t.ok("URL-only 仍在途时晚到的正文可以直接激活字幕轨", lateBody.status().phase === "official-ready", lateBody.status());
  rejectOldFetch(new TypeError("Failed to fetch"));
  await lateBody.flush();
  lateBody.tickIntervals(1000);
  await lateBody.settle();
  t.ok("已接收正文后旧 fetch 失败不回退状态或重新请求 master", lateBody.status().phase === "official-ready" && lateBody.requests.filter(r => r.url === MASTER_URL).length === 1, { status: lateBody.status(), requests: lateBody.requests });
  process.exit(t.report() ? 0 : 1);
}

module.exports = { install, response, MASTER_URL, MASTER, MEDIA, VTT };
if (require.main === module) run().catch(error => { console.error(error); process.exit(1); });
