"use strict";
// 被测代码用的浏览器 / 扩展 API 桩。三个用例共用，避免各自重复一份。
//
// 设计约束：这些桩只到「能让 content.js 跑起来」为止，不做真实渲染。
// 需要真 DOM 的行为（字幕重渲染）由 tests/render-guard.html 在真实
// Chromium 里验，不在此处假装。

const path = require("node:path");

const MASTER_EN_ONLY =
  "#EXTM3U\n" +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="English [CC]",LANGUAGE=en,URI="https://cdn.test/en/media.m3u8"\n';
const MASTER_EN_ZH =
  "#EXTM3U\n" +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="English [CC]",LANGUAGE=en,URI="https://cdn.test/en/media.m3u8"\n' +
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=subs,NAME="简体中文",LANGUAGE=zh-Hans,URI="https://cdn.test/zh/media.m3u8"\n';
const MEDIA =
  "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6,\nseg0.vtt\n#EXT-X-ENDLIST\n";
const VTT =
  "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello there my friend\n\n00:00:05.000 --> 00:00:08.000\nSecond line of dialogue\n";

const CHANNEL = "disney-bilingual-lens:v2";

function install(options) {
  const opts = options || {};
  const src = opts.src || path.join(__dirname, "..", "src");

  const env = {
    syncStore: Object.assign(
      {
        enabled: true, mode: "auto", chinese: "zh-Hans", englishFirst: true,
        fontSize: 26, bottom: 14, hoverEnabled: true, hudEnabled: false, subOffset: 0
      },
      opts.sync
    ),
    localStore: {},
    captions: [],
    hudLabels: [],
    toasts: [],
    translateLog: [],
    translateBehaviour: "ok", // ok | notok | reject
    vttMode: "ok",            // ok | fail
    fetchCount: { vtt: 0, manifest: 0 },
    currentTime: 22.5,        // 22.5 - 20s 先验 ≈ 2.5s，落在 cue 覆盖区内
    videoEl: null
  };

  global.DBLensCore = require(path.join(src, "core.js"));
  global.DBLensUI = {
    apply() {},
    setHudState(_k, label) { env.hudLabels.push(label); },
    setHudDetail() {},
    showToast(t) { env.toasts.push(t); },
    renderCaption(en, zh, meta) { env.captions.push({ en, zh, pending: !!(meta && meta.pending) }); },
    setHandlers() {},
    showCardLoading() {}, showCardResult() {}, hideCard() {},
    get isCardOpen() { return false; }
  };

  global.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith(".vtt")) {
      env.fetchCount.vtt++;
      if (env.vttMode === "fail") throw new Error("HTTP 503 @ seg0.vtt");
      return { ok: true, status: 200, text: async () => VTT };
    }
    env.fetchCount.manifest++;
    const body = u.endsWith("index.m3u8") ? (opts.tracks === "en-only" ? MASTER_EN_ONLY : MASTER_EN_ZH) : MEDIA;
    return { ok: true, status: 200, text: async () => body };
  };

  const video = {
    get currentTime() { return env.currentTime; },
    paused: false, seeking: false, readyState: 4, playbackRate: 1, duration: 600,
    clientWidth: 1280, clientHeight: 720, textTracks: [],
    addEventListener() {}
    // 故意不提供 requestVideoFrameCallback：桩里没人触发它，留着会让 500ms
    // 守护循环误判「已有帧循环」而永不渲染。
  };
  env.videoEl = video;

  let keydownHandler = null;
  global.document = {
    querySelectorAll: (sel) => (sel === "video" ? [video] : []),
    getElementById: () => null,
    addEventListener: (k, f) => { if (k === "keydown") keydownHandler = f; },
    fullscreenElement: null, documentElement: {}, body: null
  };

  let messageHandler = null;
  global.window = {
    addEventListener: (k, f) => { if (k === "message") messageHandler = f; },
    postMessage() {},
    location: { origin: "https://www.disneyplus.com" }
  };
  global.requestAnimationFrame = () => 0;

  let storageHandler = null;
  global.chrome = {
    runtime: {
      id: "test",
      getManifest: () => ({ version: "test" }),
      onMessage: { addListener() {} },
      sendMessage: (m) => {
        if (m.type !== "translate-text") return Promise.resolve({ ok: true });
        env.translateLog.push({ text: m.text, preference: m.preference });
        if (env.translateBehaviour === "reject") return Promise.reject(new Error("message port closed (SW recycled)"));
        if (env.translateBehaviour === "notok") return Promise.resolve({ ok: false, error: "HTTP 429" });
        return Promise.resolve({ ok: true, translation: "译文-" + m.preference + ":" + m.text });
      }
    },
    storage: {
      sync: {
        get: () => Promise.resolve(Object.assign({}, env.syncStore)),
        set: (o) => { Object.assign(env.syncStore, o); return Promise.resolve(); }
      },
      local: {
        get: () => Promise.resolve(Object.assign({}, env.localStore)),
        set: (o) => { Object.assign(env.localStore, o); return Promise.resolve(); },
        remove: () => Promise.resolve()
      },
      onChanged: { addListener: (f) => { storageHandler = f; } }
    }
  };

  require(path.join(src, "content.js"));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  return {
    env,
    sleep,
    // persistStatus 有 2s 节流，读状态前必须跨过去，否则拿到的是旧值
    flush: () => sleep(2300),
    status: async () => (await chrome.storage.local.get()).dblensStatus || {},
    fireManifest: () => messageHandler({
      source: global.window,
      data: { channel: CHANNEL, sender: "injected", type: "m3u8", url: "https://cdn.test/index.m3u8" }
    }),
    playerFrame: (i) => messageHandler({
      source: global.window,
      data: { channel: CHANNEL, sender: "injected", type: "player-time", position: env.currentTime + i / 60, duration: 600 }
    }),
    async frames(n) { for (let i = 0; i < n; i++) { this.playerFrame(i); await sleep(4); } },
    setSync: async (patch) => {
      Object.assign(env.syncStore, patch);
      storageHandler({}, "sync");
      await sleep(10); // 等 onChanged 里的 storage.sync.get().then() 链走完
    },
    pressKey: (code, shift) => keydownHandler({ code, shiftKey: !!shift, preventDefault() {}, target: { tagName: "BODY" } }),
    lastCaption: () => env.captions[env.captions.length - 1] || {}
  };
}

module.exports = { install };
