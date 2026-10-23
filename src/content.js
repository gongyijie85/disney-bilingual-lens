// content.js — 隔离 world 编排层
// 职责：接收 m3u8 上报 → 抓取并解析字幕轨道 → 加载 VTT → 时间同步 → 双语渲染
// 设计要点：
  //  1) Disney MAIN-world mediaPlayer API 是整集时钟的唯一主源；
  //     video.currentTime 是 blob/媒体分段相对时间，只在 API 不存在时作降级。
//  2) 官方中文轨道优先；找不到官方中文时自动降级为机器翻译（可关）。
//  3) 支持滑动窗口字幕清单：定期重拉 media playlist 并按 sequence 接力合并。
(function () {
  "use strict";

  const core = globalThis.DBLensCore;
  const ui = globalThis.DBLensUI;
  const CHANNEL = "disney-bilingual-lens:v2";
  const VERSION = chrome.runtime.getManifest().version;

  const DEFAULTS = {
    enabled: true,
    mode: "auto", // auto = 官方中文优先、缺失时机器翻译；official = 仅官方；translate = 强制机器翻译
    chinese: "zh-Hans",
    englishFirst: true,
    fontSize: 26,
    bottom: 14,
    hoverEnabled: true,
    hudEnabled: true,
    subOffset: 0 // 手动同步偏移（秒），[ ] 快捷键或弹窗滑块调节
  };

  let settings = { ...DEFAULTS };

  // ---------- 定时器统一注册表 ----------
  // 5 个匿名 setInterval + rAF 循环此前都无错误包裹：任一回调抛异常 → 该循环静默
  // 停摆 → 用户侧症状只是"字幕不见了"，且 HUD 因为 persistStatus 也在同一回调里
  // 而一并冻结，**连诊断入口都看不到**（审计 B6）。
  // 这里把所有周期任务登记到一张表：① 回调异常被捕获并写进 state.lastError，
  // 失败从"不可见"变回"可见"；② 一次性清理（killed / 自毁时）不再需要逐个记住
  // 句柄，避免漏清导致"扩展重载后仍在跑"。
  const timers = new Map(); // name -> handle

  function watch(name, fn) {
    return function guarded() {
      if (killed) return;
      try {
        fn();
      } catch (e) {
        // 上报而非吞掉：HUD 的 lastError 是使用者唯一的诊断出口
        try {
          state.lastError = "[" + name + "] " + (e && e.message ? e.message : String(e));
          persistStatus(true);
        } catch (_) { /* 上报本身失败时不再抛，避免打断循环 */ }
      }
    };
  }

  // 注册一个周期任务（同名的旧任务会被替换）
  function every(name, fn, ms) {
    clearInterval(timers.get(name));
    const handle = setInterval(watch(name, fn), ms);
    timers.set(name, handle);
    return handle;
  }

  // 周期随可见性变化的版本：每次 tick 结束后按当前 period 重排下一次。
  // 用 setTimeout 链而非 setInterval，因为 setInterval 的间隔注册后无法修改，
  // 而重排让我们能在"切到后台/切回前台"时立刻采用新节奏（含立刻补一次）。
  function everyPeriodic(name, fn, msFn) {
    const prev = timers.get(name);
    if (prev) clearTimeout(prev);
    const guarded = watch(name, fn);
    const tick = () => {
      if (killed) return;
      guarded();
      const next = typeof msFn === "function" ? msFn() : msFn;
      timers.set(name, setTimeout(tick, next));
    };
    timers.set(name, setTimeout(tick, typeof msFn === "function" ? msFn() : msFn));
  }

  function stopAllTimers() {
    for (const [, handle] of timers) { clearInterval(handle); clearTimeout(handle); }
    timers.clear();
  }

  // ---------- 生命周期：扩展上下文失效时自毁 ----------
  // 用户在播放页不刷新的情况下重载/更新扩展后，旧 content script 实例的 chrome.*
  // 会同步抛出 "Extension context invalidated"（不是 Promise 拒绝，.catch 抓不到），
  // 会让页面在控制台刷错并干扰 Disney 自己的 UI。下面用 safeChrome 包一层，
  // 检测到该错误就置 killed=true 并停掉所有计时器/键盘监听/翻译请求，让页面回到
  // 纯净的 Disney 原生状态，用户只需刷新页面即获得新版 content script。
  let killed = false;
  function safeChrome(fn) {
    if (killed) return undefined;
    try {
      return fn();
    } catch (e) {
      if (e && /Extension context invalidated/i.test(String(e.message || e))) {
        killed = true;
        try { stopAllTimers(); } catch (_) {}
        try { removeKeydown(); } catch (_) {}
        try { ui.renderCaption("", "", {}); } catch (_) {}
        try { ui.setHudState("warn", "扩展已重载"); ui.showToast("扩展已重载，请刷新 Disney+ 页面"); } catch (_) {}
        return undefined;
      }
      throw e;
    }
  }

  // ---------- 状态 ----------
  const state = {
    phase: "starting", // starting | hunting | loading | official-ready | translate-ready | waiting-clock | missing-english | error | disabled
    message: "等待 Disney 播放器",
    detail: "",
    recentM3u8: [],
    master: null, // { url, text, tracks }
    english: null, // track 对象
    chinese: null, // track 对象（官方）
    translateMode: false,
    generation: 0,
    clockSource: "video",
    trackOffset: 0, // m3u8 cue 全局时间轴 → video.currentTime 轴 的漂移修正（TextTrack 自愈）
    timelineOffset: 0, // 进度条整集时间轴与 video.currentTime 的稳态常数差
    driftFixes: 0,
    driftCandidate: null, // { value, count } 自愈去抖
    aligned: false, // 是否已完成时间轴对齐（文本指纹对齐成功后为 true）
    alignWaitStart: 0, // 开始等待对齐的时间戳（渲染门控超时用）
    slidingWindow: false, // 字幕清单为滑动窗口（首拉 MEDIA-SEQUENCE > 0）
    alignMethod: "", // 对齐方式：指纹 / MPEGTS / 估算
    slidingJoinTime: null, // 检测到滑动窗口时的 video.currentTime（几何估算兜底用）
    lastError: "",
    videoTime: 0,
    globalTime: null,
    playerApiTime: null,
    timeline: null,
    videoRef: null, // 检测 video 元素切换
    translatedCount: 0,
    lastEnglishText: "",
    lastChineseText: ""
  };

  // ---------- 设置 ----------
  function loadSettings() {
    chrome.storage.sync.get(DEFAULTS).then((stored) => {
      const previous = settings;
      settings = { ...DEFAULTS, ...stored };
      ui.apply(settings);
      if (state.master && (previous.mode !== settings.mode || previous.chinese !== settings.chinese)) chooseAndActivate(state.master.tracks);
      if (!settings.enabled) setStatus("disabled", "已停用", "在扩展弹窗中开启即可");
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    chrome.storage.sync.get(DEFAULTS).then((stored) => {
      const previous = settings;
      settings = { ...DEFAULTS, ...stored };
      ui.apply(settings);
      if (!settings.enabled) {
        setStatus("disabled", "已停用", "");
        return;
      }
      if (state.phase === "disabled") {
        if (state.english?.segments.length && (!state.chinese || state.chinese.segments.length)) setReadyStatus();
        else if (state.english) setStatus("loading", "正在载入字幕轨道", "等待清单加载或重试");
        else if (state.master) chooseAndActivate(state.master.tracks);
        else setStatus("hunting", "正在识别字幕轨道", "等待 Disney 播放器加载清单");
      }
      if (previous.chinese !== settings.chinese) {
        // 目标语言一变，旧语言的既得译文和在途响应都不能再用：代号递增让在途
        // 响应落地前被丢弃，否则切到繁体仍会持续显示简体。
        translateGen += 1;
        translateCache.clear();
        translateInflight.clear();
        for (const text of translateRetry.keys()) clearTranslateFailure(text);
        state.translatedCount = 0;
      }
      if ((previous.mode !== settings.mode || previous.chinese !== settings.chinese) && state.master) {
        chooseAndActivate(state.master.tracks);
      }
      persistStatus(true);
    });
  });

  function setStatus(phase, message, detail) {
    if (!settings.enabled && phase !== "disabled") {
      phase = "disabled";
      message = "已停用";
      detail = "在扩展弹窗中开启即可";
    }
    state.phase = phase;
    state.message = message;
    if (detail !== undefined) state.detail = detail;
    persistStatus();
    const hudInfo = { starting: ["warn", "等待"], hunting: ["warn", "找轨道"], loading: ["warn", "加载"], "official-ready": ["ok", "官方双语"], "translate-ready": ["ok", "英+翻译"], "waiting-clock": ["warn", "对时"], "missing-english": ["err", "无英轨"], error: ["err", "错误"], disabled: ["warn", "停用"] };
    const badge = hudInfo[phase] || ["warn", "…"];
    const label = phase === "official-ready" && !state.chinese ? "英文字幕" : badge[1];
    ui.setHudState(badge[0], "DBLens " + label);
  }

  let lastPersist = 0;
  function persistStatus(force) {
    if (killed) return;
    const now = Date.now();
    if (!force && now - lastPersist < 2000) return;
    lastPersist = now;
    const englishCues = state.english ? state.english.cues.length : 0;
    const chineseCues = state.chinese ? state.chinese.cues.length : 0;
    const payload = {
      dblensStatus: {
        version: VERSION,
        phase: state.phase,
        message: state.message,
        detail: state.detail,
        translateMode: state.translateMode,
        englishTrack: state.english ? state.english.name + " (" + state.english.language + ")" : "",
        chineseTrack: state.chinese ? state.chinese.name + " (" + state.chinese.language + ")" : "",
        englishCues,
        chineseCues,
        clockSource: state.clockSource,
        videoTime: state.videoTime,
        globalTime: state.globalTime,
        playerApiTime: state.playerApiTime ? state.playerApiTime.position : null,
        timeline: state.timeline,
        trackOffset: state.trackOffset,
        timelineOffset: state.timelineOffset,
        subOffset: Number(settings.subOffset) || 0,
        driftFixes: state.driftFixes,
        aligned: state.aligned,
        alignMethod: state.alignMethod,
        slidingWindow: state.slidingWindow,
        englishOffset: state.english ? state.english.offset : 0,
        chineseOffset: state.chinese ? state.chinese.offset : null,
        debugRender: state.debugRender || null,
        translatedCount: state.translatedCount,
        recentM3u8: state.recentM3u8.slice(-6),
        lastError: state.lastError,
        updatedAt: now
      }
    };
    safeChrome(() => chrome.storage.local.set(payload).catch(() => {}));
    if (settings.hudEnabled) {
      const rows = [];
      // HUD 值含来自网络的轨道名/错误串/URL，拼接 innerHTML 前必须转义
      const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
      const row = (k, v) => '<div class="row"><span class="muted">' + esc(k) + '</span><span>' + esc(v) + "</span></div>";
      rows.push(row("版本", "v" + VERSION + (state.slidingWindow ? " · 滑动窗口" : " · 全量清单")));
      rows.push('<div class="row"><span class="muted">状态</span><span><b>' + esc(state.message) + "</b></span></div>");
      if (state.detail) rows.push(row("详情", state.detail));
      rows.push(row("英文轨", state.english ? state.english.name + " · " + englishCues + " 条" : "—"));
      rows.push(row("中文轨", state.chinese ? state.chinese.name + " · " + chineseCues + " 条" : state.translateMode ? "机器翻译" : "—"));
      rows.push(row(
        "时钟",
        state.clockSource + " · 分段 " + core.formatClock(state.videoTime) +
        (Number.isFinite(state.globalTime) ? " · 整集 " + core.formatClock(state.globalTime) : "")
      ));
      if (state.english && state.english.segments.length) {
        const t = state.english;
        const last = t.segments[t.segments.length - 1];
        rows.push(row(
          "清单",
          "MSL " + (t.baseSequence || 0) + " · " + t.segments.length + " 段 · 覆盖至 " + core.formatClock(last.start + last.duration) +
          (t.mpegtsAnchor !== null ? " · 锚 " + t.mpegtsAnchor.toFixed(1) + "s" : "")
        ));
      }
      if (state.debugRender) {
        const d = state.debugRender;
        rows.push(row(
          "检索",
          "t2 " + d.t2en.toFixed(1) + "s" +
          (d.enCueStart !== null ? " · 命中 " + d.enCueStart.toFixed(1) + "~" + d.enCueEnd.toFixed(1) + "s" : " · 未命中")
        ));
      }
      rows.push(
        row(
          "偏移",
          "轴间 " + (state.trackOffset >= 0 ? "+" : "") + state.trackOffset.toFixed(2) +
          "s · 进度条 " + (state.timelineOffset >= 0 ? "+" : "") + state.timelineOffset.toFixed(2) +
          "s · 手动 " + ((Number(settings.subOffset) || 0) >= 0 ? "+" : "") + (Number(settings.subOffset) || 0).toFixed(1) + "s" +
          (state.chinese && state.chinese.offsetAligned ? " · 中文轨独立 " + (state.chinese.offset >= 0 ? "+" : "") + state.chinese.offset.toFixed(1) + "s" : "")
        )
      );
      if (state.driftFixes) rows.push(row("自愈校正", state.driftFixes + " 次"));
      if (state.slidingWindow) {
        const waited = state.alignWaitStart ? Date.now() - state.alignWaitStart : 0;
        rows.push(row("对齐", state.aligned ? "已对齐（" + (state.alignMethod || "指纹") + "）" : waited < 30000 ? "自动对齐中…（开启 Disney 原生英文字幕可加速）" : "超时，请用 Shift+[ / Shift+] 粗调"));
      }
      if (state.translateMode) rows.push(row("已翻译", state.translatedCount + " 条"));
      if (state.lastError) rows.push('<div class="err">' + esc(state.lastError) + "</div>");
      if (state.recentM3u8.length) rows.push('<div class="muted" style="margin-top:4px">最近清单:</div>' + state.recentM3u8.slice(-3).map((u) => '<div class="muted" style="overflow-wrap:anywhere">' + esc(u.split("?")[0].slice(-64)) + "</div>").join(""));
      ui.setHudDetail(rows.join(""));
    }
  }

  // ---------- 视频 / DOM 时钟 ----------

  const videoCache = { el: null, nextScan: 0 };

  function pickVideo() {
    // 热路径缓存：renderFrame 及多个媒体事件都会调用本函数，现状每帧约 6 次
    // querySelectorAll（实测约 360 次/s）。元素仍在文档中且尺寸未变时复用引用，
    // 未就绪的占位视频不能永久占住缓存；真实视频可能在 shadow DOM 中。
    const cached = videoCache.el;
    if (cached && cached.isConnected && cached.readyState > 0) return cached;
    const now = performance.now();
    if (now < videoCache.nextScan) return cached && cached.isConnected ? cached : null;
    videoCache.nextScan = now + 1000;
    const videos = [...document.querySelectorAll("video")];
    const roots = [document];
    const deadline = now + 50;
    for (let i = 0; i < roots.length && performance.now() < deadline; i++) {
      const root = roots[i];
      if (root !== document) videos.push(...root.querySelectorAll("video"));
      for (const element of root.querySelectorAll("*")) {
        if (element.id !== "disney-bilingual-lens-root" && element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    if (!videos.length) { videoCache.el = null; return null; }
    const best = videos.reduce((b, v) => {
      const score = (v.readyState > 0 ? 1e9 : 0) + v.clientWidth * v.clientHeight + (v.currentTime > 0 ? 1e6 : 0);
      const bestScore = (b.readyState > 0 ? 1e9 : 0) + b.clientWidth * b.clientHeight + (b.currentTime > 0 ? 1e6 : 0);
      return score > bestScore ? v : b;
    });
    videoCache.el = best;
    return best;
  }

  // Disney 进度条的整集秒数（内容时间轴）。Disney 播放器的时间在自定义元素
  // disney-web-player-ui 的 shadow DOM 内部（light DOM 的 querySelector 找不到！），
  // 按 marsteel/disney-plus-dual-subtitles 验证过的路径逐层穿透（v2.2.0 修复：
  // 旧版只查 light DOM 恒返回 null，导致中位数估计器没有输入、20s 前导偏移修不掉）。
  let sliderDeepCache = { el: null, expires: 0 }; // v2.2.1：深度遍历的元素缓存
  let timelineWholeSeconds = false;
  function readTimelineSeconds() {
    timelineWholeSeconds = false;
    // Priority 1: shadow DOM 内进度条（Disney+ 现行 UI）
    try {
      const playerUI = document.querySelector("disney-web-player-ui");
      const progressBar = playerUI ? playerUI.querySelector("progress-bar") : null;
      if (progressBar && progressBar.shadowRoot) {
        const ariaEl = progressBar.shadowRoot.querySelector("[aria-valuenow][aria-valuemin][aria-valuemax]");
        if (ariaEl) {
          const rawNow = ariaEl.getAttribute("aria-valuenow");
          const now = Number(rawNow);
          const min = Number(ariaEl.getAttribute("aria-valuemin"));
          const max = Number(ariaEl.getAttribute("aria-valuemax"));
          if ([now, min, max].every(Number.isFinite) && max - min >= 300 && now >= min - 1 && now <= max + 1) {
            timelineWholeSeconds = /^-?\d+$/.test(String(rawNow).trim());
            return now;
          }
        }
      }
    } catch (_) {}
    // Priority 2: slider-container 的 aria-valuenow（marsteel 兜底路径）
    try {
      const slider = document.querySelector(".slider-container");
      const rawNow = slider?.getAttribute("aria-valuenow");
      const now = Number(rawNow);
      if (Number.isFinite(now) && now > 0) {
        timelineWholeSeconds = /^-?\d+$/.test(String(rawNow).trim());
        return now;
      }
    } catch (_) {}
    // Priority 2.5: 通用 shadow DOM 深度遍历（v2.2.1）：Disney 改版后固定选择器会失效
    // （实测 disney-web-player-ui 已找不到 progress-bar），递归穿透所有 shadowRoot 找
    // aria-valuenow 滑杆，带 2s 缓存 + 50ms 扫描预算，避免拖慢渲染循环。
    try {
      if (sliderDeepCache.el && sliderDeepCache.expires > Date.now()) {
        const el = sliderDeepCache.el;
        if (el.isConnected) {
          const rawNow = el.getAttribute("aria-valuenow");
          const now = Number(rawNow);
          const min = Number(el.getAttribute("aria-valuemin") || 0);
          const max = Number(el.getAttribute("aria-valuemax"));
          if ([now, max].every(Number.isFinite) && max - min >= 300) {
            timelineWholeSeconds = /^-?\d+$/.test(String(rawNow).trim());
            return now;
          }
        } else {
          sliderDeepCache.el = null;
        }
      }
      if (document.body) {
        const deadline = Date.now() + 50;
        const queue = [document.body];
        while (queue.length && Date.now() < deadline) {
          const node = queue.shift();
          if (!node || node.nodeType !== 1) continue;
          if (node.getAttribute && node.getAttribute("aria-valuenow") !== null && node.getAttribute("aria-valuemax") !== null) {
            const rawNow = node.getAttribute("aria-valuenow");
            const now = Number(rawNow);
            const min = Number(node.getAttribute("aria-valuemin") || 0);
            const max = Number(node.getAttribute("aria-valuemax"));
            if ([now, max].every(Number.isFinite) && max - min >= 300 && now >= min - 1 && now <= max + 1) {
              sliderDeepCache = { el: node, expires: Date.now() + 2000 };
              timelineWholeSeconds = /^-?\d+$/.test(String(rawNow).trim());
              return now;
            }
          }
          if (node.shadowRoot) for (const c of node.shadowRoot.children) queue.push(c);
          for (const c of node.children) queue.push(c);
        }
      }
    } catch (_) {}
    // Priority 3: light DOM 内 role=slider（兼容旧结构）
    for (const node of document.querySelectorAll('[role="slider"][aria-valuenow][aria-valuemin][aria-valuemax]')) {
      const rawNow = node.getAttribute("aria-valuenow");
      const now = Number(rawNow);
      const min = Number(node.getAttribute("aria-valuemin"));
      const max = Number(node.getAttribute("aria-valuemax"));
      if ([now, min, max].every(Number.isFinite) && max - min >= 300 && now >= min - 1 && now <= max + 1) {
        timelineWholeSeconds = /^-?\d+$/.test(String(rawNow).trim());
        return now;
      }
    }
    return null;
  }

  // Disney keeps an exact full-episode millisecond clock in a visually hidden
  // accessibility leaf. Unlike video.currentTime, this value does not reset to
  // a period-local clock after a far seek. Cache the leaf so the shadow-DOM walk
  // is paid only when Disney rebuilds its player UI.
  let accessibleClockCache = { el: null, nextScan: 0 };
  let lastAbsoluteAnchor = { seconds: null, video: null };
  function readAccessibleClock() {
    try {
      // Current Disney player: a light-DOM live region directly under
      // disney-web-player. This fast path makes seek calibration immediate.
      for (const element of document.querySelectorAll("disney-web-player .text-to-speech-status")) {
        const text = (element.textContent || "").trim();
        const seconds = core.parseAccessibleClockText(text);
        if (!Number.isFinite(seconds)) continue;
        accessibleClockCache = { el: element, nextScan: Date.now() + 2000 };
        return { seconds, text };
      }

      const cached = accessibleClockCache.el;
      if (cached && cached.isConnected) {
        const text = (cached.textContent || "").trim();
        const seconds = core.parseAccessibleClockText(text);
        if (Number.isFinite(seconds)) return { seconds, text };
      } else if (cached) {
        accessibleClockCache.el = null;
      }

      const now = Date.now();
      if (!document.body || now < accessibleClockCache.nextScan) return null;
      accessibleClockCache.nextScan = now + 2000;
      const deadline = performance.now() + 50;
      const queue = [document.body];
      for (let i = 0; i < queue.length && performance.now() < deadline; i++) {
        const node = queue[i];
        if (!node || node.nodeType !== 1) continue;
        const element = node;
        if (element.id !== "disney-bilingual-lens-root" && element.shadowRoot) {
          for (const child of element.shadowRoot.children) queue.push(child);
        }
        for (const child of element.children) queue.push(child);
        if (element.childElementCount !== 0) continue;
        const text = (element.textContent || "").trim();
        if (!text || text.length > 120) continue;
        const seconds = core.parseAccessibleClockText(text);
        if (!Number.isFinite(seconds)) continue;
        accessibleClockCache = { el: element, nextScan: now + 2000 };
        return { seconds, text };
      }
    } catch (_) {}
    return null;
  }

  function readPlayerApiTime(video) {
    const sample = state.playerApiTime;
    const now = performance.now();
    if (!sample || now - sample.receivedAt > 1500) return null;
    return core.projectPlayerTime(
      sample,
      now,
      !video || video.paused || video.seeking,
      video?.playbackRate
    );
  }

  // ---------- 轨道管理 ----------

  const SEGMENT_MAX_ATTEMPTS = 3;

  // loaded 同时承担「已完成」与「在途去重」两个职责，失败时会被退回，所以
  // segAttempts / segPoisoned 必须与它一起重置：否则换集或滑动窗口切回全量
  // 清单后，会带着上一集的标毒状态，那些分段永远不再加载。
  function resetSegmentProgress(track) {
    track.loaded = new Set();
    track.segAttempts = new Map();
    track.segPoisoned = new Set();
  }

  function trackObject(meta) {
    return {
      ...meta,
      segments: [], // { url, start(playlist 轴), duration, sequence }
      loaded: new Set(),
      segAttempts: new Map(), // url -> { attempts, nextAt } 失败退避
      segPoisoned: new Set(), // 连败到上限的分段，不再重试但计入错误
      cues: [], // { start(全局), end(全局), text }
      mpegtsAnchor: null, // MPEGTS 轴 → playlist 轴 的归一常数
      offset: 0, // playlist 轴 → 渲染主轴（进度条稳态轴）的分轨偏移（v2.1.0）
      offsetAligned: false, // 该轨是否已有独立偏移
      reloadTimer: 0
    };
  }

  let activePlaylistLoad = null;
  let lastReloadErrorTrack = null;

  function isActiveTrack(track, gen) {
    return !killed && gen === state.generation && (track === state.english || track === state.chinese);
  }

  function stopTrackReload(track) {
    clearInterval(track.reloadTimer);
    timers.delete("reload:" + (track.lang || track.url || "track"));
  }

  function clearActiveTracks() {
    state.generation += 1;
    for (const track of [state.english, state.chinese]) if (track) stopTrackReload(track);
    state.english = null;
    state.chinese = null;
    state._signature = "";
    state.translateMode = false;
    state.lastError = "";
    state.debugRender = null;
    state.lastEnglishText = "";
    state.lastChineseText = "";
    activePlaylistLoad = null;
    lastReloadErrorTrack = null;
    ui.renderCaption("", "", {});
  }

  function setReadyStatus() {
    if (!settings.enabled) {
      setStatus("disabled", "已停用", "在扩展弹窗中开启即可");
      return;
    }
    setStatus(
      state.translateMode ? "translate-ready" : "official-ready",
      state.translateMode ? "双语就绪（英 + 机器翻译）" : state.chinese ? "官方双语字幕已就绪" : "官方英文字幕已就绪",
      state.english.name + (state.chinese ? " + " + state.chinese.name : "")
    );
  }

  async function loadActivePlaylists(gen) {
    const load = activePlaylistLoad;
    const english = state.english;
    const chinese = state.chinese;
    if (!load || load.gen !== gen || !isActiveTrack(english, gen) || load.pending || load.done || Date.now() < load.nextAt) return;
    load.pending = true;
    if (load.attempts && settings.enabled) setStatus("loading", "正在重试字幕轨道", "网络恢复后会自动继续加载");
    try {
      await buildPlaylist(english, gen, load.parsedEnglish);
      if (!isActiveTrack(english, gen)) return;
      if (chinese) await buildPlaylist(chinese, gen);
      if (!isActiveTrack(english, gen)) return;
      load.done = true;
      if (state.lastError === load.error) state.lastError = "";
      setReadyStatus();
      persistStatus(true);
    } catch (e) {
      if (!isActiveTrack(english, gen)) return;
      load.attempts += 1;
      load.nextAt = Date.now() + (load.attempts >= 3 ? 60000 : 2000 * 2 ** (load.attempts - 1));
      load.error = e.message;
      state.lastError = e.message;
      if (settings.enabled) setStatus("error", "字幕轨道加载失败", e.message);
      persistStatus(true);
    } finally {
      load.pending = false;
    }
  }

  every("playlist-retry", () => {
    if (activePlaylistLoad && !activePlaylistLoad.done) loadActivePlaylists(state.generation);
  }, 1000);

  async function fetchText(url) {
    // 字幕 CDN 常以 ACAO:* 响应。跨域携带 Cookie 会让可读的清单被 CORS
    // 拒绝；同源保留默认凭据，跨域仍使用 URL 自带的签名。
    const res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status + " @ " + url.split("?")[0].slice(-48));
    return res.text();
  }

  const manifestInspections = new Map();
  let manifestEpoch = 0;

  function inspectM3u8(url, capturedText) {
    if (killed || typeof url !== "string" || !/\.m3u8(?:$|[?#])/i.test(url)) return;
    const key = url.split("?")[0];
    const recentIndex = state.recentM3u8.findIndex((u) => u.split("?")[0] === key);
    if (recentIndex >= 0) state.recentM3u8[recentIndex] = url;
    else state.recentM3u8.push(url);
    if (state.recentM3u8.length > 12) state.recentM3u8.shift();
    let entry = manifestInspections.get(key);
    if (!entry || entry.url !== url) {
      entry = { url, epoch: manifestEpoch, pending: false, done: false, attempts: 0, nextAt: 0 };
      manifestInspections.set(key, entry);
      if (manifestInspections.size > 400) manifestInspections.delete(manifestInspections.keys().next().value);
    }
    // 正文可以晚于 URL-only 请求到达；即使那次请求失败，也必须接收。
    if (typeof capturedText === "string" && capturedText.includes("#EXTM3U")) {
      if (entry.text === capturedText) return;
      entry.text = capturedText;
      entry.done = true;
      onManifestText(url, capturedText);
      return;
    }
    if (entry.pending || entry.done || entry.attempts >= 3 || Date.now() < entry.nextAt) return;
    entry.pending = true;
    entry.attempts += 1;
    fetchText(url)
      .then((text) => {
        if (killed || entry.done || entry.epoch !== manifestEpoch || manifestInspections.get(key) !== entry) return;
        entry.done = true;
        onManifestText(url, text);
      })
      .catch((e) => {
        if (killed || entry.done || entry.epoch !== manifestEpoch || manifestInspections.get(key) !== entry) return;
        entry.nextAt = Date.now() + 2000 * Math.pow(2, entry.attempts - 1);
        if (!state.master) setStatus("hunting", "正在识别字幕轨道", "探测中（" + e.message + "）");
      })
      .finally(() => { entry.pending = false; });
  }

  every("manifest-retry", () => {
    for (const entry of manifestInspections.values()) {
      if (entry.epoch === manifestEpoch && !entry.done && !entry.pending && entry.attempts < 3 && Date.now() >= entry.nextAt) inspectM3u8(entry.url);
    }
  }, 1000);

  function onManifestText(url, text) {
    if (!text.includes("#EXTM3U")) return;

    // master：包含字幕轨道声明
    if (text.includes("TYPE=SUBTITLES")) {
      const tracks = core.parseSubtitleTracks(text, url);
      if (!tracks.length) return;
      // 片头/辅助清单只有 forced 字幕，不代表正片换集，也不能使仍在途的
      // 正片探测失效。已有完整轨道时继续使用，初次发现时仅保留诊断信息。
      if (tracks.every((track) => track.forced)) {
        if (!state.master) {
          state.master = { url, tracks };
          chooseAndActivate(tracks);
        }
        return;
      }
      // 换集只使旧发现请求失效，不受模式切换或 R 重载轨道的代次影响。
      if ((!state.master || state.master.url !== url) && (state.english || core.pickEnglishTrack(tracks))) manifestEpoch += 1;
      state.master = { url, tracks };
      chooseAndActivate(tracks);
      return;
    }

    // 字幕 media playlist（可能被直接上报，例如播放器直连字幕清单）
    const parsed = core.parseMediaSegments(text, url);
    if (parsed.segments.length && !state.english && parsed.segments.every((segment) => /\.vtt(?:$|[?#])/i.test(segment.url))) {
      const declared = state.master?.tracks.find((track) => track.url.split("?")[0] === url.split("?")[0]);
      const filename = new URL(url).pathname.split("/").pop();
      const explicitEnglish = /^(?:composite_)?(?:en|eng)(?:[-_](?:[A-Za-z]{2}|SDH|CC))?(?:_|\.m3u8)/i.test(filename) && !/forced/i.test(filename);
      // 视频/音频分段不能成为字幕；语言不明或 forced 轨不能冒充英文。
      const meta = declared || (explicitEnglish ? { language: "en", name: "English (direct)", forced: false, url } : null);
      if (!meta || !core.pickEnglishTrack([meta])) return;
      state.master = { url, tracks: [meta], parsedPlaylist: parsed };
      chooseAndActivate(state.master.tracks);
    }
  }

  function chooseAndActivate(tracks) {
    const english = core.pickEnglishTrack(tracks);
    const wantOfficialChinese = settings.mode !== "translate";
    const chinese = wantOfficialChinese ? core.pickChineseTrack(tracks, settings.chinese) : null;
    const useTranslate = settings.mode === "translate" || (!chinese && settings.mode === "auto");

    if (!english) {
      clearActiveTracks();
      setStatus("missing-english", "未找到英文字幕轨", "该内容无英文轨道（" + tracks.map((t) => t.language).join(", ") + "）");
      return;
    }

    // 签名必须含 useTranslate：无官方中文轨时，「仅官方字幕」与「始终机器翻译」
    // 的中文行语义不同，若都折叠成同一个占位值就会被下面的早退跳过。
    const signature = [english.url, chinese ? chinese.url : "none", useTranslate ? "mt" : "official"].join("|");
    if (state.english && state._signature === signature) return;
    clearActiveTracks();
    state._signature = signature;
    state.english = trackObject(english);
    state.chinese = chinese ? trackObject(chinese) : null;
    state.translateMode = useTranslate;
    // 新轨道 = 新时间轴，重新对齐
    state.trackOffset = 0;
    state.aligned = false;
    state.alignWaitStart = 0;
    state.slidingWindow = false;
    state.alignMethod = "";
    state.slidingJoinTime = null;
    state.driftCandidate = null;
    textIndex = null;
    alignBadgeShown = false;

    if (useTranslate) {
      setStatus("loading", "英文字幕轨已找到", "官方中文缺失，将使用机器翻译（" + (settings.chinese === "zh-Hant" ? "繁体" : "简体") + "）");
    } else {
      setStatus("loading", chinese ? "正在载入官方双语字幕" : "正在载入官方英文字幕", english.name + (chinese ? " + " + chinese.name : ""));
    }

    const gen = state.generation;
    activePlaylistLoad = { gen, pending: false, done: false, attempts: 0, nextAt: 0, error: "", parsedEnglish: state.master?.url === english.url ? state.master.parsedPlaylist : null };
    loadActivePlaylists(gen);
  }

  async function buildPlaylist(track, gen, capturedPlaylist) {
    const parsed = capturedPlaylist || core.parseMediaSegments(await fetchText(track.url), track.url);
    if (!isActiveTrack(track, gen)) return;
    if (!parsed.segments.length) throw new Error("字幕清单没有分段");
    applyPlaylistToTrack(track, parsed);
    schedulePlaylistReload(track);
  }

  // 把 media playlist 解析结果套到轨道上；滑动窗口（播放位置超出 playlist 覆盖）时
  // 用 video.currentTime / 进度条推测全局偏移。
  function applyPlaylistToTrack(track, parsed) {
    if (state.master?.parsedPlaylist && state.master.url === track.url) state.master.parsedPlaylist = parsed;
    const prevLen = track.segments.length;
    const prevLast = track.segments[prevLen - 1];

    // 滑动窗口切回全量清单（极少见）：时间轴回归全局，撤销窗口期偏移并丢弃旧轴数据强制重载
    if (parsed.mediaSequence === 0 && prevLen > 0 && state.slidingWindow) {
      state.slidingWindow = false;
      state.aligned = true;
      state.trackOffset = 0;
      track.segments = parsed.segments;
      track.baseSequence = 0;
      track.cues = [];
      resetSegmentProgress(track);
      track.offset = 0;
      track.offsetAligned = false;
      textIndex = null;
      return;
    }

    // 首拉即滑动窗口（从中途开始观看）：清单只覆盖当前播放位置附近，
    // playlist 时间轴 ≠ 视频全局时间轴 —— 标记后由 MPEGTS/文本指纹对齐求出真实时间差
    if (prevLen === 0 && parsed.mediaSequence > 0) {
      const video = pickVideo();
      const vt = video && Number.isFinite(video.currentTime) ? video.currentTime : null;
      if (vt === null || parsed.playlistDuration < vt - 5) {
        state.slidingWindow = true;
        state.slidingJoinTime = vt;
        if (!state.alignWaitStart) state.alignWaitStart = Date.now();
      }
    }
    track.targetDuration = parsed.targetDuration || 0;

    if (parsed.mediaSequence === 0 || prevLen === 0) {
      // 全量/EVENT 清单：playlist 时间轴 = 全局时间轴（offset 由自愈机制微调）
      track.segments = parsed.segments;
      track.baseSequence = parsed.mediaSequence;
      track.timeOffset = 0;
    } else {
      // 滑动窗口接力：新窗口第一段对应旧窗口中的同一 sequence
      const firstSeq = parsed.segments[0].sequence;
      const known = track.segments.find((s) => s.sequence === firstSeq);
      const windowOffset = known ? known.start - parsed.segments[0].start : prevLast ? prevLast.start + prevLast.duration : 0;
      const merged = new Map(track.segments.map((s) => [s.url, s]));
      for (const seg of parsed.segments) {
        if (!merged.has(seg.url)) {
          merged.set(seg.url, { ...seg, start: seg.start + windowOffset });
        }
      }
      track.segments = [...merged.values()].sort((a, b) => a.start - b.start);
    }
    // 已加载但被清掉的 cue 保留（cues 不重建，只增）
  }

  function schedulePlaylistReload(track) {
    clearInterval(track.reloadTimer);
    const gen = state.generation;
    // 走统一注册表：异常被捕获上报，且 killed 时随其余定时器一起停掉
    track.reloadTimer = every("reload:" + (track.lang || track.url || "track"), () => {
      if (!isActiveTrack(track, gen)) return;
      // 异步体内也要捕获（watch 只包住同步段）
      Promise.resolve(fetchText(track.url))
        .then((text) => {
          if (!isActiveTrack(track, gen)) return;
          const parsed = core.parseMediaSegments(text, track.url);
          if (parsed.segments.length) {
            applyPlaylistToTrack(track, parsed);
            if (lastReloadErrorTrack === track && state.lastError === track.reloadError) state.lastError = "";
            track.reloadError = "";
          }
        })
        .catch((e) => {
          if (!isActiveTrack(track, gen)) return;
          track.reloadError = "[reload] " + (e && e.message ? e.message : String(e));
          state.lastError = track.reloadError;
          lastReloadErrorTrack = track;
        });
    }, 30000);
  }

  // ---------- VTT 分段加载 ----------

  async function loadSegment(track, seg) {
    if (track.loaded.has(seg.url) || track.segPoisoned.has(seg.url)) return;
    const pending = track.segAttempts.get(seg.url);
    if (pending && Date.now() < pending.nextAt) return; // 退避期内不重打
    track.loaded.add(seg.url); // 兼作在途去重，失败时退回
    const gen = state.generation;
    try {
      const text = await fetchText(seg.url);
      if (!isActiveTrack(track, gen)) return;
      const { cues, mpegtsSeconds, localBase } = core.parseVttSegment(text);
      let mpegtsBase = null;
      if (mpegtsSeconds !== null && Number.isFinite(localBase)) {
        mpegtsBase = mpegtsSeconds - localBase;
        if (track.mpegtsAnchor === null) track.mpegtsAnchor = mpegtsBase - seg.start;
        // 滑动窗口 + MPEGTS 映射 = 一步对齐（首选方案，无需原生字幕轨）：
        // X-TIMESTAMP-MAP 的 MPEGTS 是全局时间轴（原 1.x 插件直接以它为 cue 时间轴、
        // 用进度条时间检索成功——实证 MPEGTS 轴 ≈ 进度条轴）。
        // v2.1.0：偏移按轨道独立（track.offset），英/中轨窗口起点不同也能各自对齐。
        if (state.slidingWindow && track.mpegtsAnchor !== null && Math.abs(track.mpegtsAnchor) > 1) {
          const want = -track.mpegtsAnchor;
          if (!track.offsetAligned || Math.abs(track.offset - want) > 0.3) {
            track.offset = want;
            track.offsetAligned = true;
            state.driftFixes += 1;
            state.driftCandidate = null;
            if (track === state.english) {
              state.trackOffset = want; // 状态展示（英文轨偏移）
              if (!state.aligned) {
                state.aligned = true;
                state.alignMethod = "MPEGTS";
                alignBadgeShown = false;
                restoreBadge();
              }
            }
            persistStatus(true);
          }
        }
      }
      // Anti-Drift：检测 VTT 是否为绝对时间戳（cue 时间即全局时间）。
      // Disney 已知问题：部分分段 VTT 的 cue 是绝对时间（或出现"7.5 分钟偏移"类
      // 绝对/相对误判）。判定法（移植 marsteel）：第一 cue 起点 >10s 且与 M3U8 中
      // 该分段的累计偏移接近（<120s）→ 视为 absolute，直接以 cue 时间为全局时间，
      // 不再叠加 seg.start。
      const isAbsoluteVtt =
        cues.length > 0 &&
        cues[0].start > 10 &&
        seg.start > 10 &&
        Math.abs(cues[0].start - seg.start) < 120;
      const mapped = cues.map((cue) => {
        let start;
        if (mpegtsBase !== null && track.mpegtsAnchor !== null) {
          start = mpegtsBase + cue.start - track.mpegtsAnchor; // 归一到 playlist 时间轴
        } else if (isAbsoluteVtt) {
          start = cue.start; // absolute VTT：cue 时间即全局时间
        } else {
          start = seg.start + cue.start; // 相对型：叠加分段偏移
        }
        return { start, end: start + (cue.end - cue.start), text: cue.text };
      });
      if (mapped.length) {
        // 增量归并：每个分段到达都会走这里，全量 dedupeCues 的 O(n log n) 会随
        // 累积 cue 数线性放大（实测 320 段时累计 770ms）。mergeCues 为 O(n+m)，
        // 且已用 5000 组随机时序验证与原实现完全等价。
        track.cues = core.mergeCues(track.cues, mapped);
      }
      track.segAttempts.delete(seg.url);
    } catch (e) {
      if (!isActiveTrack(track, gen)) return;
      track.loaded.delete(seg.url);
      const attempts = (pending ? pending.attempts : 0) + 1;
      if (attempts >= SEGMENT_MAX_ATTEMPTS) {
        // 标毒而非静默丢弃：渲染循环每帧都会调用本函数，不设上限就退化成帧率级
        // 请求风暴；但也不能悄悄不显示，否则整段字幕无声缺失无从诊断。
        track.segPoisoned.add(seg.url);
        track.segAttempts.delete(seg.url);
        state.lastError = "VTT 分段连续 " + attempts + " 次失败: " + e.message;
      } else {
        track.segAttempts.set(seg.url, { attempts, nextAt: Date.now() + 1000 * 2 ** attempts });
        state.lastError = "VTT 分段加载失败（第 " + attempts + " 次，退避重试中）: " + e.message;
      }
      persistStatus(true);
    }
  }

  // ---------- 时钟自愈：TextTrack 文本匹配 ----------
  // Disney 播放器自己的 TextTrack cue 与 video.currentTime 同轴；
  // 拿它当前显示的文本到我们的 cue 表里找相同文本，两者时间差即漂移量。
  // 去抖：连续两次测得一致的 drift 才应用，防止单次误匹配造成大跳。

  function normalizeCueText(s) {
    return String(s || "")
      .replace(/<[^>]+>/g, "")
      .replace(/[^\w'’ ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  let textIndex = null; // Map<normalizedText, cue>，随 cues 增长惰性重建
  function getTextIndex(track) {
    if (!textIndex || textIndex.size !== track.cues.length) {
      textIndex = new Map();
      for (const cue of track.cues) {
        const key = normalizeCueText(cue.text);
        if (key && !textIndex.has(key)) textIndex.set(key, cue);
      }
    }
    return textIndex;
  }

  // 读取某个 TextTrack 当前正在显示的 cue；disabled 轨道临时切 hidden 强制解析
  function currentTextTrackCue(video, tt) {
    let cues = tt.cues;
    let restored = false;
    if ((!cues || !cues.length) && tt.mode === "disabled") {
      try {
        tt.mode = "hidden";
        cues = tt.cues;
        restored = true;
      } catch (_) {
        return null;
      }
    }
    if (!cues) return null;
    let found = null;
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (video.currentTime >= cue.startTime && video.currentTime <= cue.endTime) {
        found = cue;
        break;
      }
    }
    if (restored) {
      try { tt.mode = "disabled"; } catch (_) {}
    }
    return found;
  }

  let calibrating = false;
  async function calibrateFromTextTracks() {
    const video = pickVideo();
    const track = state.english;
    if (calibrating || !video || !track || track.cues.length < 5) return;
    calibrating = true;
    try {
      for (const tt of video.textTracks) {
        if (tt.kind && !/subtitle|caption/i.test(tt.kind)) continue;
        const cue = currentTextTrackCue(video, tt);
        if (!cue) continue;
        const text = typeof cue.text === "string" ? cue.text : "";
        const key = normalizeCueText(text);
        if (!key || !/[a-z]/.test(key)) continue;
        const match = getTextIndex(track).get(key);
        if (!match) continue;
        // 符号约定（v2.0.3 修正 / v2.1.0 分轨化）：渲染用 time2 = video + tl + enOff + sub 检索 cue 表，
        // 目标是 time2 命中 match.start，故 enOff 目标值 = (match.start − cue.startTime) − tl − sub。
        // drift 是要"加到 enOff 上"的修正量 = 目标值 − 当前值。
        const enOff = state.english.offset || 0;
        const drift = (match.start - cue.startTime) - enOff - state.timelineOffset - (Number(settings.subOffset) || 0);
        if (Math.abs(drift) <= 0.9 || Math.abs(drift) >= 7200) break;
        if (Math.abs(drift) > 30) {
          // 大偏移（轴突变/中途接入）：立即应用，不等去抖
          state.english.offset = enOff + drift;
          state.trackOffset = state.english.offset;
          state.driftFixes += 1;
          state.driftCandidate = null;
          persistStatus(true);
          break;
        }
        // 去抖：连续两次一致（±0.4s）才应用
        const cand = state.driftCandidate;
        if (cand && Math.abs(cand.value - drift) < 0.4) {
          cand.count += 1;
          if (cand.count >= 2) {
            state.english.offset = enOff + drift;
            state.trackOffset = state.english.offset;
            state.driftFixes += 1;
            state.driftCandidate = null;
            persistStatus(true);
          }
        } else {
          state.driftCandidate = { value: drift, count: 1 };
        }
        break;
      }
    } finally {
      calibrating = false;
    }
  }

  // 强制读取 TextTrack 的全部 cue（disabled 轨道临时切 hidden）
  function getCuesForce(tt) {
    let cues = tt.cues;
    if ((!cues || !cues.length) && tt.mode === "disabled") {
      try {
        tt.mode = "hidden";
        cues = tt.cues;
      } catch (_) {
        return null;
      }
      try { tt.mode = "disabled"; } catch (_) {}
    }
    return cues && cues.length ? cues : null;
  }

  function restoreBadge() {
    const b = { "official-ready": ["ok", state.chinese ? "官方双语" : "英文字幕"], "translate-ready": ["ok", "英+翻译"] }[state.phase];
    if (b) ui.setHudState(b[0], "DBLens " + b[1]);
  }

  // 全量文本指纹对齐：把原生 TextTrack 的多条 cue 文本到我们的 cue 表里匹配，
  // 用多点时间差 K（原生轴 - 我们的轴）交叉验证，一次求出整条时间轴差。
  // 专治"从中途开始看"：滑动窗口清单的时间轴与视频轴整体错位几十分钟，
  // 小步自愈收敛太慢，这里一步到位。成功后 aligned = true。
  function alignViaTextTrackIndex() {
    const video = pickVideo();
    const track = state.english;
    if (!video || !track || track.cues.length < 8) return false;
    const index = getTextIndex(track);
    const samples = [];
    for (const tt of video.textTracks) {
      if (tt.kind && !/subtitle|caption/i.test(tt.kind)) continue;
      const cues = getCuesForce(tt);
      if (!cues) continue;
      for (let i = 0; i < cues.length && samples.length < 24; i++) {
        const cue = cues[i];
        const key = normalizeCueText(cue.text);
        if (!key || key.length < 6 || !/[a-z]/.test(key)) continue;
        if (!index.has(key)) continue;
        samples.push({ key, ttStart: cue.startTime });
      }
      if (samples.length >= 24) break;
    }
    if (samples.length < 2) return false;
    // 长句更唯一：按文本长度降序、同一文本只取一次、最多 6 个样本
    samples.sort((a, b) => b.key.length - a.key.length);
    const seen = new Set();
    const ks = [];
    for (const s of samples) {
      if (seen.has(s.key)) continue;
      seen.add(s.key);
      ks.push(s.ttStart - index.get(s.key).start);
      if (ks.length >= 6) break;
    }
    if (ks.length < 2) return false;
    ks.sort((a, b) => a - b);
    if (ks[ks.length - 1] - ks[0] >= 1.0) return false; // 命中点互相矛盾（疑似重复台词误配），放弃本次
    const k = ks[Math.floor(ks.length / 2)];
    // 符号约定（v2.0.3 修正）：k = 原生轴时间 − 我方 cue 轴时间（中途接入时 k = 窗口起点 W）。
    // 渲染用 time2 = video + timelineOffset + 轨偏移 检索我方 cue，需 time2 = match.start，
    // 故轨偏移目标 = −k − timelineOffset − subOffset。v2.1.0 起写入英文轨独立偏移。
    const target = -k - state.timelineOffset - (Number(settings.subOffset) || 0);
    if (!Number.isFinite(target) || Math.abs(target) >= 7200) return false;
    if (Math.abs(target - (state.english.offset || 0)) < 0.9) {
      // 与当前偏移一致 = 已对齐
      if (!state.aligned) {
        state.aligned = true;
        state.alignMethod = "指纹";
        alignBadgeShown = false;
        restoreBadge();
        persistStatus(true);
      }
      return true;
    }
    state.english.offset = target;
    state.english.offsetAligned = true;
    state.trackOffset = target;
    state.aligned = true;
    state.alignMethod = "指纹";
    state.driftFixes += 1;
    state.driftCandidate = null;
    alignBadgeShown = false;
    restoreBadge();
    persistStatus(true);
    return true;
  }

  // ---------- 手动同步微调 ----------
  // [ = 字幕提前 0.5s，] = 字幕延后 0.5s，\ = 归零，R = 强制重新对齐

  // R 键：清掉全部对齐状态并重拉清单，重新走 MPEGTS/指纹/估算三层对齐流程。
  // 用于对齐被污染（换集后状态残留、窗口切换异常等）时的一键自愈。
  function resetAlignment() {
    if (killed) return;
    state.trackOffset = 0;
    state.aligned = false;
    state.alignWaitStart = Date.now();
    state.alignMethod = "";
    state.slidingWindow = false;
    state.slidingJoinTime = null;
    state.driftCandidate = null;
    translateRetry.clear();
    lastTranslateErrorText = null;
    state.lastError = "";
    textIndex = null;
    alignBadgeShown = false;
    diffSamples.length = 0;
    state._offsetSeeded = false;
    state.timelineOffset = 0;
    state.globalTime = null;
    lastAbsoluteAnchor = { seconds: null, video: null };
    const gen = ++state.generation;
    for (const t of [state.english, state.chinese]) {
      if (!t) continue;
      t.segments = [];
      t.cues = [];
      // R 是用户唯一的自救入口：连标毒集合也要清，否则按 R 之后被标毒的
      // 分段仍然永久不加载，这个键对本次的失败退避就等于失效。
      resetSegmentProgress(t);
      t.mpegtsAnchor = null;
      t.offset = 0;
      t.offsetAligned = false;
    }
    ui.renderCaption("", "", {});
    ui.showToast("正在重新对齐…（R 键）");
    if (state.english) {
      for (const track of [state.english, state.chinese]) if (track) stopTrackReload(track);
      activePlaylistLoad = { gen, pending: false, done: false, attempts: 0, nextAt: 0, error: "" };
      if (settings.enabled) setStatus("loading", "正在重新加载字幕轨道", "");
      loadActivePlaylists(gen);
    } else {
      for (const [key, entry] of [...manifestInspections]) {
        if (entry.done || entry.epoch !== manifestEpoch) continue;
        manifestInspections.delete(key);
        inspectM3u8(entry.url);
      }
      window.postMessage({ channel: CHANNEL, sender: "content", type: "hello" }, "*");
    }
    persistStatus(true);
  }

  function adjustOffset(delta) {
    if (killed) return;
    const next = Math.round(((Number(settings.subOffset) || 0) + delta) * 10) / 10;
    settings.subOffset = Math.max(-30, Math.min(30, next));
    safeChrome(() => chrome.storage.sync.set({ subOffset: settings.subOffset }).catch(() => {}));
    const sign = settings.subOffset > 0 ? "+" : "";
    ui.showToast("字幕偏移 " + sign + settings.subOffset.toFixed(1) + "s（[ ] 微调 · Shift+[ ] 粗调 10s · R 重新对齐 · \\ 归零）");
    persistStatus(true);
  }

  // killer（扩展重载）时必须能摘掉本监听：此前它是匿名函数、从未 removeEventListener，
  // 且 preventDefault 在 killed 检查之外——结果是扩展重载后仍持续吞掉 [ ] \ R 四个按键，
  // 与"让页面回到纯净 Disney 原生状态"的设计意图正好相反（审计 B5）。
  function onKeydown(event) {
    if (killed) return; // 先判自毁：不再吞按键、不再 preventDefault
    if (event.target && /^(input|textarea|select)$/i.test(event.target.tagName || "")) return;
    // 用 event.code 识别按键（Shift+[ 在多数布局下 event.key 是 "{"）
    if (event.code === "BracketLeft") {
      adjustOffset(event.shiftKey ? -10 : -0.5);
      event.preventDefault();
    } else if (event.code === "BracketRight") {
      adjustOffset(event.shiftKey ? 10 : 0.5);
      event.preventDefault();
    } else if (event.code === "Backslash") {
      if (Number(settings.subOffset) !== 0) {
        adjustOffset(-(Number(settings.subOffset) || 0));
      }
      event.preventDefault();
    } else if (event.code === "KeyR") {
      resetAlignment();
      event.preventDefault();
    }
  }
  document.addEventListener("keydown", onKeydown, true);

  function removeKeydown() {
    try { document.removeEventListener("keydown", onKeydown, true); } catch (_) {}
  }

  // ---------- 机器翻译队列 ----------

  // translateCache 改 LRU（上限条数见下）。
  // 背景（审计 B4/P6）：此前它只增不减，一部 1000+ 句的长片会把全片译文长期驻留内存；
  // 且长片下会无限累积。超过上限时逐出最久未使用者——字幕是"就近访问"模式
  // （当前句 ± 预取 2 句），LRU 命中率足够，被逐出的只是早已播过的段落。
  const TRANSLATE_CACHE_MAX = 1200;
  const translateCache = new Map(); // text -> zh（仅"已定论"的结果才进这张表；LRU）

  function cacheGet(text) {
    if (!translateCache.has(text)) return undefined;
    // 触碰即刷新：Map 迭代顺序即插入顺序，删后重插即置为最新
    const v = translateCache.get(text);
    translateCache.delete(text);
    translateCache.set(text, v);
    return v;
  }

  function cacheSet(text, value) {
    if (translateCache.has(text)) translateCache.delete(text);
    translateCache.set(text, value);
    while (translateCache.size > TRANSLATE_CACHE_MAX) {
      const oldest = translateCache.keys().next().value;
      if (oldest === undefined) break;
      translateCache.delete(oldest);
    }
  }
  const translateInflight = new Map();
  const translateRetry = new Map(); // text -> { attempts, nextAt, error }
  let lastTranslateErrorText = null;
  // 翻译结果三态（审计 B2）：
  //   有译文   → cacheSet(text, 译文)          终态
  //   确认无译文 → cacheSet(text, "")           终态（上游明确表示给不出，重试无意义）
  //   未决/失败 → **不进缓存**，留在 translateRetry 里等退避重试
  //
  // 修复前的缺陷：连败 3 次后 `cacheSet(text, "")`，把"连续失败"与"上游确实无译文"
  // 压成同一个空串终态，而 requestTranslation 开头 `translateCache.has(text)` 即早退
  // → 一次网络抖动（或 SW 被回收）就让该行**整集不再出中文**，且 HUD 的
  // "已翻译 N 条"看不出异常。v1 的既有语义本是"错误和网址结果不缓存"，
  // 这里恢复到该语义。
  //
  // 退出条件：连败到上限后置为"未决冷却"——不写缓存，但显著拉长下次重试间隔，
  // 既不会按帧重打，也不会永久放弃（下次 seek 回来或播放到附近时可再试）。
  const TRANSLATE_MAX_ATTEMPTS = 3;
  const TRANSLATE_COOLDOWN_MS = 60000; // 连败后的冷却期，不是终态
  let translateGen = 0; // 目标语言偏好变化时代递增，用于丢弃过期的在途响应

  function noteTranslateFailure(text, reason) {
    const attempts = (translateRetry.get(text)?.attempts || 0) + 1;
    state.lastError = "翻译第 " + attempts + " 次失败（" + reason + "）：" + text.slice(0, 40);
    lastTranslateErrorText = text;
    if (attempts >= TRANSLATE_MAX_ATTEMPTS) {
      // 冷却而非标毒：不写缓存（保持"未决"），但把下次尝试推到 60s 后。
      // 与"失败即终态"的关键差别是：播放头再次经过这一句时仍有机会重试。
      translateRetry.set(text, { attempts, nextAt: Date.now() + TRANSLATE_COOLDOWN_MS, error: state.lastError });
      return;
    }
    translateRetry.set(text, { attempts, nextAt: Date.now() + 1000 * 2 ** attempts, error: state.lastError });
  }

  function clearTranslateFailure(text) {
    const pending = translateRetry.get(text);
    if (pending && lastTranslateErrorText === text && state.lastError === pending.error) {
      state.lastError = "";
      lastTranslateErrorText = null;
    }
    translateRetry.delete(text);
  }

  function requestTranslation(text) {
    if (!text || killed) return;
    if (translateCache.has(text) || translateInflight.has(text)) return;
    const pending = translateRetry.get(text);
    if (pending && Date.now() < pending.nextAt) return; // 退避期内不打扰上游

    const gen = translateGen;
    const p = safeChrome(() => chrome.runtime
      .sendMessage({ type: "translate-text", text, preference: settings.chinese })
      .then((res) => {
        translateInflight.delete(text);
        if (gen !== translateGen) return ""; // 语言偏好已变，这条结果作废
        if (!res || !res.ok) {
          noteTranslateFailure(text, (res && res.error) || "后台无响应");
          return "";
        }
        // ok 即定论：空串表示上游确实给不出译文，属于终态而非失败
        const zh = res.translation || "";
        cacheSet(text, zh);
        clearTranslateFailure(text);
        if (zh) state.translatedCount += 1;
        return zh;
      })
      .catch((e) => {
        translateInflight.delete(text);
        if (gen === translateGen) noteTranslateFailure(text, e.message || "请求异常");
        return "";
      }));
    // 上下文已失效时 safeChrome 返回 undefined；记成在途会让该句永远停在 pending
    if (p) translateInflight.set(text, p);
  }

  function translateFor(cue) {
    if (!cue) return "";
    requestTranslation(cue.text);
    // 预取后续两条，减少等待
    const idx = state.english.cues.indexOf(cue);
    for (let i = 1; i <= 2; i++) {
      const next = state.english.cues[idx + i];
      if (next) requestTranslation(next.text);
    }
    const value = cacheGet(cue.text);
    return value === undefined ? "" : value;
  }

  // ---------- 渲染循环 ----------

  let renderTimer = 0;
  let frameVideo = null;
  let frameHandle = 0;
  let eventVideo = null;
  // 窗口裁剪参数与节流时间戳（审计 B4）。前 5 分钟覆盖回看，后 15 分钟覆盖预读；
  // 两者都远大于一次 seek 的跨度，故正常观看不会触发重新加载。
  const PRUNE_BEFORE = 300;
  const PRUNE_AFTER = 900;
  let lastPruneAt = 0;
  const diffSamples = []; // 进度条-video 稳态差的滑动样本（中位数估计用）
  function renderFrame(frame = null) {
      if (!settings.enabled || killed) return;
      const video = pickVideo();
      const messagePlayerTime = Number.isFinite(frame?.playerTime) ? frame.playerTime : null;
      const playerApiTime = Number.isFinite(messagePlayerTime) ? messagePlayerTime : readPlayerApiTime(video);
      // The page API is authoritative. Avoid expensive shadow-DOM fallbacks on
      // this hot path; they are only needed on older/unsupported player builds.
      const sliderTimeline = Number.isFinite(playerApiTime) ? null : readTimelineSeconds();
      const accessibleClock = Number.isFinite(playerApiTime) ? null : readAccessibleClock();
      state.timeline = Number.isFinite(playerApiTime)
        ? playerApiTime
        : accessibleClock ? accessibleClock.seconds : sliderTimeline;

      if (!state.english || !state.english.segments.length) {
        if (video) state.videoTime = Number.isFinite(frame?.mediaTime) && frame.video === video
          ? frame.mediaTime
          : video.currentTime;
        persistStatus();
        return;
      }

      // ---- 统一时钟：video.currentTime + 常数偏移（进度条整集时间差 + TextTrack 漂移 + 手动微调）----
      // 不在两个时钟源之间切换 —— 进度条 aria-valuenow 更新粒度约 1s，直接当主时钟
      // 会让字幕以 0~1s 的随机滞后跳动；改为估计"进度条 - video"的稳态常数差。
      let time = null;
      if (Number.isFinite(playerApiTime)) {
        const videoTime = video && Number.isFinite(video.currentTime)
          ? Number.isFinite(frame?.mediaTime) && frame.video === video ? frame.mediaTime : video.currentTime
          : 0;
        state.videoTime = videoTime;
        state.globalTime = playerApiTime;
        state.timelineOffset = playerApiTime - videoTime;
        state._offsetSeeded = true;
        state.videoRef = video;
        diffSamples.length = 0;
        time = playerApiTime;
        state.clockSource = "player-api";
      } else if (video && Number.isFinite(video.currentTime)) {
        // video 元素切换（下一集 / 播放器重建）时重置偏移估计
        if (state.videoRef && state.videoRef !== video) {
          state.timelineOffset = 0;
          diffSamples.length = 0;
          state._offsetSeeded = false;
          lastAbsoluteAnchor = { seconds: null, video: null };
        }
        state.videoRef = video;
        // requestVideoFrameCallback's mediaTime is the timestamp of the frame
        // being handed to the compositor. It avoids the 250ms polling delay
        // from the former render loop and remains tied to the media/audio clock.
        const videoTime = Number.isFinite(frame?.mediaTime) && frame.video === video
          ? frame.mediaTime
          : video.currentTime;
        state.videoTime = videoTime;
        const hasFreshAbsoluteAnchor = accessibleClock && !video.seeking && (
          lastAbsoluteAnchor.video !== video ||
          lastAbsoluteAnchor.seconds !== accessibleClock.seconds
        );
        if (hasFreshAbsoluteAnchor) {
          // Rebuild the global mapping after a seek. Disney may keep the same
          // video element while currentTime jumps to a new media-period origin,
          // so video identity alone is not a sufficient reset signal.
          state.timelineOffset = accessibleClock.seconds - videoTime;
          state._offsetSeeded = true;
          diffSamples.length = 0;
          lastAbsoluteAnchor = { seconds: accessibleClock.seconds, video };
        }
        if (!state._offsetSeeded) {
          // Apply the known media lead before any optional DOM refinement. This
          // is especially important when the only slider value is quantized and
          // deliberately excluded from fine calibration below.
          state._offsetSeeded = true;
          state.timelineOffset = -20;
          diffSamples.push(-20, -20, -20, -20, -20, -20, -20, -20);
        }
        if (video.seeking) {
          diffSamples.length = 0; // seek 过渡期数据无效
        } else if (!accessibleClock && state.timeline !== null && !timelineWholeSeconds) {
          // 进度条稳态差的中位数估计（v2.1.0 算法 / v2.2.0 先验加速）：
          // Disney+ 播放器给 video 元素加了约 20s 前导缓冲（marsteel 实测
          // disneyStableOffset=20），video.currentTime 比内容/字幕时间轴大 ~20s。
          // 预填 20 秒先验让估计器立刻收敛，避免冷启动阶段字幕差一整段。
          const diff = state.timeline - videoTime;
          diffSamples.push(diff);
          if (diffSamples.length > 12) diffSamples.shift();
          if (diffSamples.length >= 8) {
            const sorted = [...diffSamples].sort((a, b) => a - b);
            const med = sorted[Math.floor(sorted.length / 2)];
            const iqr = sorted[Math.floor(sorted.length * 0.75)] - sorted[Math.floor(sorted.length * 0.25)];
            if (iqr < 1.2) state.timelineOffset = Math.abs(med) > 0.3 ? med : 0;
          }
        }
        // A whole-second aria-valuenow is suitable for finding a player and
        // detecting large seeks, but not for sub-second calibration: some
        // Disney builds update it only once per second. Preserve the existing
        // media/text-track calibration rather than injecting a stale value.
        time = videoTime + state.timelineOffset;
        state.globalTime = time;
        state.clockSource = (Number.isFinite(frame?.mediaTime) && frame.video === video ? "video-frame" : "video") +
          (accessibleClock ? "+absolute" : Math.abs(state.timelineOffset) > 0.2 ? "+timeline" : "");
      } else if (state.timeline !== null) {
        time = state.timeline;
        state.globalTime = time;
        state.clockSource = "timeline";
      } else {
        setStatus("waiting-clock", "等待播放器时间", "未检测到 video 元素或进度条");
        ui.renderCaption("", "", {});
        return;
      }

      const sub = Number(settings.subOffset) || 0;
      // 分轨偏移（v2.1.0）：英/中轨窗口起点/时间基可能不同，各自对齐；
      // 中文轨无独立锚点时沿用英文轨偏移
      const enOff = state.english.offset || 0;
      const zhOff = state.chinese ? (state.chinese.offsetAligned ? state.chinese.offset : enOff) : 0;
      const t2en = time + enOff + sub;
      const t2zh = time + zhOff + sub;
      state.trackOffset = enOff; // 状态展示

      // 按需加载分段；对齐等待期改为加载全部窗口分段（数量少），保证指纹对齐有数据可用
      if (state.slidingWindow && !state.aligned) {
        for (const seg of state.english.segments) loadSegment(state.english, seg);
        if (state.chinese) {
          for (const seg of state.chinese.segments) loadSegment(state.chinese, seg);
        }
      } else {
        const near = core.segmentIndexesNear(state.english.segments, t2en);
        for (const i of near) loadSegment(state.english, state.english.segments[i]);
        if (state.chinese) {
          for (const i of core.segmentIndexesNear(state.chinese.segments, t2zh)) {
            loadSegment(state.chinese, state.chinese.segments[i]);
          }
        }
      }

      // 窗口裁剪（审计 B4）：cues/loaded 此前只增不减，连刷剧集内存单调增长。
      // 保留播放位置前 5 分钟、后 15 分钟——覆盖回看与预读，远超一次 seek 的跨度；
      // 被裁掉的分段其 url 同步从 loaded 移除，再次需要时会重新加载而不是永久丢失。
      // 节流：每 30s 至多一次（虚拟时钟），避免每帧都做窗口计算。
      if (Date.now() - lastPruneAt > 30000) {
        lastPruneAt = Date.now();
        for (const [track, center] of [[state.english, t2en], [state.chinese, t2zh]]) {
          if (!track || !track.cues.length) continue;
          const { cues: kept, dropped } = core.pruneCues(track.cues, center, PRUNE_BEFORE, PRUNE_AFTER);
          if (!dropped.length) continue;
          track.cues = kept;
          for (const c of dropped) {
            // 用文本反查所属分段不可靠，故按时间区间释放：命中该 cue 的分段重新可加载
            for (const seg of track.segments) {
              if (c.start >= seg.start && c.start < seg.start + (seg.duration || 6)) {
                track.loaded.delete(seg.url);
                break;
              }
            }
          }
          textIndex = null; // cue 表变了，指纹索引需重建
        }
      }

      // 渲染门控：滑动窗口尚未完成对齐时不显示字幕（避免整体错位几十分钟的字幕干扰观看），
      // 30 秒超时后放行，由用户 Shift+[ / Shift+] 粗调兜底
      if (state.slidingWindow && !state.aligned) {
        const waited = state.alignWaitStart ? Date.now() - state.alignWaitStart : 0;
        if (waited < 30000) {
          ui.renderCaption("", "", {});
          if (!alignBadgeShown) {
            alignBadgeShown = true;
            ui.setHudState("warn", "DBLens 对齐中");
          }
          persistStatus();
          return;
        }
      }

      const englishCue = core.cueAt(state.english.cues, t2en);
      let chineseText = "";
      let meta = { pending: false };
      if (state.chinese) {
        const zhCue = core.cueAt(state.chinese.cues, t2zh);
        chineseText = zhCue ? zhCue.text : "";
      } else if (state.translateMode) {
        chineseText = translateFor(englishCue);
        meta.pending = englishCue && !chineseText && translateInflight.has(englishCue.text);
      }
      // 诊断快照（HUD 展示）：当前检索时间与命中 cue 的窗口
      state.debugRender = {
        t2en,
        enCueStart: englishCue ? englishCue.start : null,
        enCueEnd: englishCue ? englishCue.end : null
      };

      if (englishCue || chineseText) {
        if (englishCue) state.lastEnglishText = englishCue.text;
        if (chineseText) state.lastChineseText = chineseText;
        ui.renderCaption(englishCue ? englishCue.text : "", chineseText, meta);
      } else {
        ui.renderCaption("", "", {});
      }
      persistStatus();
  }

  function attachVideoRenderEvents(video) {
    if (!video || video === eventVideo) return;
    eventVideo = video;
    const renderFromEvent = () => {
      if (video !== pickVideo()) return;
      renderFrame();
      ensureVideoFrameLoop();
    };
    for (const eventName of ["playing", "pause", "seeking", "seeked", "ratechange", "loadedmetadata", "timeupdate"]) {
      video.addEventListener(eventName, renderFromEvent, { passive: true });
    }
  }

  function ensureVideoFrameLoop() {
    const video = pickVideo();
    attachVideoRenderEvents(video);
    if (video !== frameVideo) {
      if (frameVideo && frameHandle && typeof frameVideo.cancelVideoFrameCallback === "function") {
        frameVideo.cancelVideoFrameCallback(frameHandle);
      }
      frameVideo = video;
      frameHandle = 0;
    }
    if (!video || typeof video.requestVideoFrameCallback !== "function" || frameHandle) return false;
    frameHandle = video.requestVideoFrameCallback((_now, metadata) => {
      frameHandle = 0;
      if (video !== pickVideo()) {
        ensureVideoFrameLoop();
        return;
      }
      renderFrame({ video, mediaTime: Number(metadata?.mediaTime) });
      ensureVideoFrameLoop();
    });
    return true;
  }

  // 后台降频：页面不可见时把守护类周期任务放宽（审计 P5 —— 此前 4 个 interval
  // 与主世界 rAF 在后台照跑，笔记本电池可见消耗）。
  //
  // 关键取舍：**降频而不是停止**。完全停掉会在用户切回页面的瞬间显示旧字幕，
  // 因为字幕检索依赖这些循环推进的时钟锚点。放宽到 2s 足以让视频本身的后台
  // 节流与我们的开销对齐，恢复可见时立刻补一次渲染。
  function period(visibleMs, hiddenMs) {
    return document.hidden ? hiddenMs : visibleMs;
  }

  let visibilityHooked = false;
  function onVisibilityChange() {
    // 恢复可见时立刻补一帧，避免"切回来先看到旧字幕"再等下个周期
    if (!document.hidden) {
      try { renderFrame(); } catch (e) { state.lastError = "[visibility] " + (e && e.message ? e.message : String(e)); }
    }
  }

  function startRenderLoop() {
    clearInterval(renderTimer);
    renderFrame();
    ensureVideoFrameLoop();
    // Covers player reconstruction, a paused video (which emits no frame
    // callbacks), and browsers without requestVideoFrameCallback.
    renderTimer = every("render", () => {
      if (!settings.enabled) return;
      // 后台时跳过整轮采样：没有观众，重算时钟只烧电
      if (document.hidden) return;
      const hasFrameLoop = ensureVideoFrameLoop();
      const video = pickVideo();
      // requestVideoFrameCallback can be registered while paused but will not
      // fire until playback resumes. Keep sampling the asynchronously updated
      // Disney accessibility clock after pause/seek so the new global anchor is
      // applied without requiring another user action.
      if (!hasFrameLoop || !video || video.paused || video.seeking) renderFrame();
    }, 500);
    if (!visibilityHooked) {
      visibilityHooked = true;
      try { document.addEventListener("visibilitychange", onVisibilityChange); } catch (_) {}
    }
  }

  // 自愈循环（较慢）。后台时放宽到 15s：校准只在"有新数据可比对"时有意义，
  // 而后台期间主世界上报的 player-time 本就稀疏（rAF 已停）。
  everyPeriodic("calibrate", () => {
    if (settings.enabled) calibrateFromTextTracks();
  }, () => period(5000, 15000));

  // 快速对齐循环：滑动窗口/中途接入时一次性求出时间轴差；
  // 非滑动窗口时也会尝试（K≈0 立即确认对齐，无副作用）
  let alignBadgeShown = false;
  let alignFails = 0;
  everyPeriodic("align", () => {
    if (!settings.enabled) return;
    // 滑动窗口下即使已对齐也持续运行：修正 MPEGTS 起点残差（如 c≠0）
    if (state.aligned && !state.slidingWindow) return;
    if (state.english && state.english.cues.length >= 8) {
      if (alignViaTextTrackIndex()) alignFails = 0;
      else alignFails += 1;
    }
    // 几何估算兜底（最后手段）：原生字幕轨不可用且 VTT 无 MPEGTS 映射时，
    // 假设滑动窗口起点 ≈ 加入播放的位置（回看约 1 个分段），误差用 Shift 粗调补
    if (state.slidingWindow && !state.aligned && alignFails >= 3 && state.slidingJoinTime != null && state.english) {
      const back = Math.max(0, state.english.targetDuration || 6);
      const est = -Math.max(0, state.slidingJoinTime - back);
      state.english.offset = est;
      state.english.offsetAligned = true;
      state.trackOffset = est;
      state.aligned = true;
      state.alignMethod = "估算";
      state.driftCandidate = null;
      alignBadgeShown = false;
      restoreBadge();
      persistStatus(true);
    }
  }, () => period(3000, 10000));
  // ---------- 悬停查词 ----------

  function setupHover() {
    ui.setHandlers({
      wordActivate(button, card) {
        const word = button.dataset.lookup;
        const sentence = state.lastEnglishText || "";
        ui.showCardLoading(word);
        if (killed) return;
        safeChrome(() => chrome.runtime
          .sendMessage({ type: "lookup-word", word, context: sentence, preference: settings.chinese })
          .then((res) => {
            if (!ui.isCardOpen) return;
            if (!res || !res.ok) {
              ui.showCardResult({ word, wordZh: "", contextZh: "", note: (res && res.error) || "查询失败" });
              return;
            }
            const r = res.result;
            ui.showCardResult({
              word: r.word,
              phonetic: r.phonetic,
              partOfSpeech: r.partOfSpeech,
              definition: r.definition,
              wordZh: r.wordZh,
              contextZh: r.contextZh,
              context: sentence,
              officialChinese: state.lastChineseText || "",
              note: [
                res.cached ? "本机缓存" : "",
                r.wordZh ? "Google 翻译" : "",
                r.definition ? "dictionaryapi.dev" : ""
              ].filter(Boolean).join(" · ")
            });
          })
          .catch((e) => {
            if (ui.isCardOpen) ui.showCardResult({ word, wordZh: "", contextZh: "", note: "查询失败: " + e.message });
          }));
      },
      speak(text) {
        try {
          const u = new SpeechSynthesisUtterance(text);
          u.lang = "en-US";
          u.rate = 0.9;
          speechSynthesis.cancel();
          speechSynthesis.speak(u);
        } catch (_) {}
      }
    });
  }

  // ---------- 与 MAIN world 通信 ----------

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL) return;
    if (msg.sender === "injected" && msg.type === "m3u8") {
      inspectM3u8(msg.url, msg.text);
    } else if (msg.sender === "injected" && msg.type === "player-time" &&
        Number.isFinite(msg.position) && Number.isFinite(msg.duration) &&
        msg.duration > 0 && msg.position >= 0 && msg.position <= msg.duration + 1) {
      const video = pickVideo();
      const reconciled = core.reconcilePlayerSample(
        state.playerApiTime,
        { position: msg.position, duration: msg.duration },
        performance.now(),
        !video || video.paused || video.seeking,
        video?.playbackRate
      );
      if (reconciled) {
        state.playerApiTime = reconciled;
        if (reconciled.discontinuity) {
          diffSamples.length = 0;
          lastAbsoluteAnchor = { seconds: null, video: null };
        }
        // Disney native subtitles change on this same private playhead update.
        // Render now instead of waiting for a potentially sparse or stalled
        // requestVideoFrameCallback from the period-local <video> element.
        if (settings.enabled && !killed) {
          renderFrame({ video, playerTime: reconciled.position });
        }
      }
    } else if (msg.sender === "injected" && msg.type === "ready") {
      setStatus("hunting", "正在识别字幕轨道", "已连接播放器 hook");
      persistStatus(true);
    }
  });

  // ---------- 启动 ----------

  loadSettings();
  setupHover();
  startRenderLoop();
  setStatus("starting", "等待 Disney 播放器", "打开一部影片后自动接管");
  persistStatus(true);

  // 兜底：若 MAIN world hook 已注入过（SPA 导航后 content script 未必重跑），
  // 主动请求它重发已知清单
  setTimeout(() => {
    window.postMessage({ channel: CHANNEL, sender: "content", type: "hello" }, "*");
  }, 800);
})();
