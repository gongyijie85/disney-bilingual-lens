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
    currentTime: 2.5,         // 落在桩 VTT 的 cue 区间（1–8s）内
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
    // 让"摘除监听"可观测：killed 后应真的走这里，否则 [ ] \ R 会继续被吞
    removeEventListener: (k, f) => { if (k === "keydown" && keydownHandler === f) keydownHandler = null; },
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

  // 虚拟时钟：被测代码的退避（translateRetry / segAttempts）与状态节流
  // （persistStatus）都读 Date.now，接管它就能把「等过 2 秒退避」变成一次
  // 显式推进。好处不只是快——它让「退避期内不得重打」从概率断言变成确定性的：
  // 时间没被推进，就绝不该有新请求。CI 慢机器上的定时器饥饿再也红不了。
  // performance.now 保持真实，播放器采样的 1.5s 新鲜度判断仍按真实时间走。
  let vnow = Date.now();
  const realDateNow = Date.now;
  Date.now = () => vnow;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  return {
    env,
    sleep,
    advance: (ms) => { vnow += ms; },
    now: () => vnow,
    realNow: () => realDateNow(),
    // 每帧之间留一点真实时间让 fetch / sendMessage 的 Promise 落地；
    // 这个间隔不影响任何断言，因为退避判定只看虚拟时钟。
    async drive(n, gap) {
      for (let i = 0; i < n; i++) {
        this.playerFrame(i);
        await sleep(gap === undefined ? 6 : gap);
      }
    },
    status: async () => (await chrome.storage.local.get()).dblensStatus || {},
    // 状态写入被 persistStatus 的 2s 虚拟节流挡住；推进虚拟时钟再跑一帧即可，
    // 不再需要真实 sleep 跨窗口。
    async flush() { vnow += 2100; await this.playerFrame(0); await sleep(20); },
    fireManifest: () => messageHandler({
      source: global.window,
      data: { channel: CHANNEL, sender: "injected", type: "m3u8", url: "https://cdn.test/index.m3u8" }
    }),
    playerFrame: (i) => messageHandler({
      source: global.window,
      data: { channel: CHANNEL, sender: "injected", type: "player-time", position: env.currentTime + i / 60, duration: 600 }
    }),
    setSync: async (patch) => {
      Object.assign(env.syncStore, patch);
      storageHandler({}, "sync");
      await sleep(20); // 等 onChanged 里的 storage.sync.get().then() 链走完
    },
    pressKey: (code, shift) => {
      if (!keydownHandler) return; // 已被摘除 → 页面自己处理
      keydownHandler({ code, shiftKey: !!shift, preventDefault() {}, target: { tagName: "BODY" } });
    },
    // 与 pressKey 相同，但把事件原样交给调用方，便于观测 preventDefault 是否被调用
    // （teardown-keys 用例需要区分"被拦下"与"交还页面"）。
    pressKeyRaw: (evt) => { if (keydownHandler) keydownHandler(evt); },
    hasKeydown: () => typeof keydownHandler === "function",
    lastCaption: () => env.captions[env.captions.length - 1] || {}
  };
}

module.exports = { install };
