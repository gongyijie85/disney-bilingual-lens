// ui.js — 隔离 world 渲染层：双语字幕 / 悬停查词卡 / 诊断 HUD
// 与 content.js 同在一个隔离 world，通过 window.DBLensUI 直接调用。
(function () {
  "use strict";

  const settings = {
    enabled: true,
    englishFirst: true,
    fontSize: 26,
    bottom: 14,
    hoverEnabled: true,
    hudEnabled: true
  };

  let host = null;
  let shadow = null;
  let stage = null;
  let captionStack = null;
  let englishLine = null;
  let chineseLine = null;
  let card = null;
  let hud = null;
  let hudPanel = null;
  let toast = null;
  let toastTimer = 0;
  let pinned = false;
  let hideTimer = 0;
  let hoverTimer = 0;
  let onWordActivate = null; // (lookup, sentence, buttonEl) => void
  let onSpeak = null;
  let nativeSubtitleStyle = null;
  const NATIVE_SUBTITLE_STYLE_ID = "disney-bilingual-lens-hide-native-subtitles";

  function setNativeSubtitlesHidden(hidden) {
    if (!hidden) {
      nativeSubtitleStyle?.remove();
      nativeSubtitleStyle = null;
      return;
    }
    if (nativeSubtitleStyle?.isConnected) return;
    document.getElementById(NATIVE_SUBTITLE_STYLE_ID)?.remove();
    nativeSubtitleStyle = document.createElement("style");
    nativeSubtitleStyle.id = NATIVE_SUBTITLE_STYLE_ID;
    // Disney 的字幕节点位于这个宿主的 shadowRoot 内；宿主透明可隐藏整层而不改变布局。
    nativeSubtitleStyle.textContent = "timed-text-override-region { opacity: 0 !important; } .hive-subtitle-renderer-wrapper { visibility: hidden !important; }";
    (document.head || document.documentElement).appendChild(nativeSubtitleStyle);
  }

  const CSS = `
    :host { all: initial; }
    .stage {
      position: fixed; inset: 0; z-index: 2147483647;
      pointer-events: none;
      font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
      --db-size: 26px;
      --db-bottom: 14vh;
    }
    *, *::before, *::after { box-sizing: border-box; }
    .captions {
      position: absolute; left: 4vw; right: 4vw; bottom: var(--db-bottom);
      display: flex; flex-direction: column; gap: 4px;
      align-items: center; text-align: center;
      font-size: var(--db-size); font-weight: 700; line-height: 1.28;
      text-shadow: 0 2px 3px rgba(0,0,0,.98), 0 0 8px rgba(0,0,0,.9), 0 0 18px rgba(0,0,0,.7);
      white-space: pre-line;
    }
    .captions[hidden] { display: none; }
    .line { max-width: min(92vw, 1500px); width: fit-content; min-height: 1.28em; pointer-events: none; }
    .english { color: #fff; }
    .chinese { color: #ffd166; }
    .word {
      all: unset; display: inline; color: inherit; font: inherit;
      pointer-events: auto; cursor: pointer;
      border-bottom: 2px solid transparent; margin-bottom: -2px;
      transition: color 100ms ease, border-color 100ms ease;
    }
    .word:hover, .word[data-active="true"] {
      color: #eafcff; border-bottom-color: #78d5e4;
      text-shadow: 0 0 8px rgba(120,213,228,.5), 0 2px 3px #000;
    }
    .stage[data-hover="false"] .word { pointer-events: none; cursor: default; }

    .card {
      position: fixed; width: min(400px, calc(100vw - 24px));
      left: 14px; bottom: 160px;
      pointer-events: auto; overflow: hidden;
      color: #eef4f2; background: rgba(9,18,30,.97);
      border: 1px solid rgba(120,213,228,.35); border-radius: 14px;
      box-shadow: 0 18px 50px rgba(0,0,0,.6);
      backdrop-filter: blur(14px);
      font-size: 13px; line-height: 1.45;
    }
    .card[hidden] { display: none; }
    .card-head { display: flex; align-items: baseline; gap: 10px; padding: 12px 14px 0; }
    .card-word { font-size: 20px; font-weight: 750; color: #fff; }
    .card-phonetic { color: #8fb3c0; font-family: Consolas, monospace; font-size: 12px; }
    .card-speak {
      all: unset; margin-left: auto; cursor: pointer; color: #78d5e4;
      width: 30px; height: 30px; display: grid; place-items: center;
      border: 1px solid rgba(120,213,228,.3); border-radius: 50%;
    }
    .card-speak:hover { background: rgba(120,213,228,.15); }
    .card-close {
      all: unset; cursor: pointer; color: #cfe3ea; flex: 0 0 30px;
      width: 30px; height: 30px; display: grid; place-items: center;
      border: 1px solid rgba(120,213,228,.3); border-radius: 50%; font-size: 20px;
    }
    .card-close:hover { background: rgba(120,213,228,.15); }
    .card-close:focus-visible { outline: 2px solid #78d5e4; outline-offset: 2px; }
    .card-body { padding: 8px 14px 12px; }
    .card-pos { color: #9fb7c2; font-size: 10px; text-transform: uppercase; letter-spacing: .08em; }
    .card-def { color: #d7e3e8; margin-top: 4px; }
    .card-zh { color: #ffd166; font-size: 17px; font-weight: 700; margin-top: 8px; }
    .card-ctx { color: #b9cdd6; margin-top: 6px; font-size: 12px; }
    .card-ctx-label { color: #78a3b1; font-size: 10px; letter-spacing: .1em; }
    .card-official {
      margin-top: 8px; padding: 6px 9px; color: #a9c4cd; font-size: 11.5px;
      background: rgba(255,255,255,.05); border-left: 2px solid rgba(255,209,102,.6);
    }
    .card-official[hidden] { display: none; }
    .card-foot { padding: 7px 14px 10px; color: #6f8a99; font-size: 10px; font-family: Consolas, monospace; }

    .hud {
      position: fixed; top: 14px; right: 14px;
      pointer-events: auto; display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
      font-size: 12px;
    }
    .hud[hidden] { display: none; }
    .hud-badge {
      display: flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 999px; cursor: pointer;
      background: rgba(9,18,30,.82); color: #cfe3ea; border: 1px solid rgba(255,255,255,.12);
      font-family: Consolas, monospace; font-size: 11px;
      backdrop-filter: blur(8px);
    }
    .hud-dot { width: 8px; height: 8px; border-radius: 50%; background: #888; }
    .hud-dot.ok { background: #34d399; }
    .hud-dot.warn { background: #fbbf24; }
    .hud-dot.err { background: #f87171; }
    .hud-panel {
      min-width: 250px; max-width: 330px;
      padding: 10px 12px; border-radius: 10px;
      background: rgba(9,18,30,.94); color: #cfe3ea;
      border: 1px solid rgba(255,255,255,.14);
      font-family: Consolas, monospace; font-size: 11px; line-height: 1.6;
      backdrop-filter: blur(10px);
    }
    .hud-panel[hidden] { display: none; }
    .hud-panel b { color: #fff; }
    .hud-panel .err { color: #fca5a5; }
    .hud-panel .muted { color: #7d97a3; }
    .hud-panel .row { display: flex; justify-content: space-between; gap: 12px; }
    .hud-panel .row span:last-child { text-align: right; overflow-wrap: anywhere; }

    .toast {
      position: fixed; left: 50%; bottom: calc(var(--db-bottom) + 6.5em);
      transform: translateX(-50%);
      padding: 8px 16px; border-radius: 999px;
      background: rgba(9,18,30,.92); color: #eaf6fa;
      border: 1px solid rgba(120,213,228,.4);
      font-size: 14px; font-weight: 600;
      backdrop-filter: blur(10px);
      opacity: 0; transition: opacity 140ms ease;
      pointer-events: none;
    }
    .toast.visible { opacity: 1; }
  `;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function mount() {
    if (!host) return;
    const parent = document.fullscreenElement || document.body || document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  }

  function ensureRoot() {
    if (host) {
      if (!host.isConnected) mount();
      return;
    }
    document.getElementById("disney-bilingual-lens-root")?.remove();
    document.getElementById(NATIVE_SUBTITLE_STYLE_ID)?.remove();
    host = document.createElement("div");
    host.id = "disney-bilingual-lens-root";
    shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;

    stage = el("div", "stage");
    stage.dataset.hover = String(settings.hoverEnabled);

    captionStack = el("div", "captions");
    captionStack.hidden = true;
    englishLine = el("div", "line english");
    chineseLine = el("div", "line chinese");
    captionStack.append(englishLine, chineseLine);

    card = el("div", "card");
    card.hidden = true;
    card.innerHTML = `
      <div class="card-head">
        <span class="card-word"></span>
        <span class="card-phonetic"></span>
        <button class="card-speak" title="朗读">▶</button>
        <button type="button" class="card-close" aria-label="关闭取词卡" title="关闭取词卡（Esc）">×</button>
      </div>
      <div class="card-body">
        <div class="card-pos"></div>
        <div class="card-def"></div>
        <div class="card-zh"></div>
        <div class="card-ctx"><span class="card-ctx-label">当前语境</span> <span class="card-ctx-text"></span></div>
        <div class="card-official" hidden></div>
      </div>
      <div class="card-foot"></div>
    `;
    card.querySelector(".card-speak").addEventListener("click", (e) => {
      e.stopPropagation();
      if (onSpeak) onSpeak(card.dataset.word || "");
    });
    card.querySelector(".card-close").addEventListener("click", (event) => {
      event.stopPropagation();
      hideCard();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || card.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      hideCard();
    }, true);

    hud = el("div", "hud");
    hud.hidden = !settings.hudEnabled;
    const badge = el("div", "hud-badge");
    const dot = el("span", "hud-dot");
    const label = el("span", "hud-label", "DBLens");
    badge.append(dot, label);
    hudPanel = el("div", "hud-panel");
    hudPanel.hidden = true;
    badge.addEventListener("click", () => {
      hudPanel.hidden = !hudPanel.hidden;
    });
    hud.append(hudPanel, badge);
    hud._dot = dot;
    hud._label = label;

    toast = el("div", "toast");
    toast.hidden = true;

    stage.append(captionStack, card, hud, toast);
    shadow.append(style, stage);
    mount();

    new MutationObserver(() => {
      if (host && !host.isConnected) mount();
    }).observe(document.documentElement, { childList: true, subtree: true });

    englishLine.addEventListener("pointerover", (event) => {
      if (!settings.hoverEnabled) return;
      const btn = event.target.closest?.("button.word");
      if (!btn) return;
      clearTimeout(hideTimer);
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => activateWord(btn, false), 140);
    });
    englishLine.addEventListener("pointerout", (event) => {
      if (pinned) return;
      const next = event.relatedTarget;
      if (next && (englishLine.contains(next) || card.contains(next))) return;
      clearTimeout(hoverTimer);
      scheduleHide();
    });
    englishLine.addEventListener("click", (event) => {
      if (!settings.hoverEnabled) return;
      const btn = event.target.closest?.("button.word");
      if (!btn) return;
      event.preventDefault();
      const same = btn.dataset.active === "true" && pinned;
      pinned = !same;
      if (same) hideCard();
      else activateWord(btn, true);
    });
    card.addEventListener("pointerenter", () => clearTimeout(hideTimer));
    card.addEventListener("pointerleave", () => {
      if (!pinned) scheduleHide();
    });
    document.addEventListener("fullscreenchange", mount);
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideCard, 180);
  }

  function hideCard() {
    if (!card) return;
    clearTimeout(hoverTimer);
    clearTimeout(hideTimer);
    card.hidden = true;
    card.querySelector(".word")?.removeAttribute("data-active");
    englishLine?.querySelector('[data-active="true"]')?.removeAttribute("data-active");
    pinned = false;
  }

  function activateWord(button, pin) {
    clearTimeout(hideTimer);
    if (pin) pinned = true;
    englishLine?.querySelector('[data-active="true"]')?.removeAttribute("data-active");
    button.dataset.active = "true";
    ensureRoot();
    card.hidden = false;
    card.dataset.word = button.dataset.lookup || button.textContent;
    if (onWordActivate) onWordActivate(button, card);
  }

  // ---------- 公开 API ----------

  function apply(next) {
    Object.assign(settings, next || {});
    ensureRoot();
    stage.style.setProperty("--db-size", Math.max(16, Math.min(54, Number(settings.fontSize) || 26)) + "px");
    stage.style.setProperty("--db-bottom", Math.max(4, Math.min(34, Number(settings.bottom) || 14)) + "vh");
    stage.dataset.hover = String(Boolean(settings.hoverEnabled));
    englishLine.style.order = settings.englishFirst ? "1" : "2";
    chineseLine.style.order = settings.englishFirst ? "2" : "1";
    hud.hidden = !settings.hudEnabled;
    if (!settings.hoverEnabled) hideCard();
    if (!settings.enabled) {
      captionStack.hidden = true;
      setNativeSubtitlesHidden(false);
      hideCard();
    }
  }

  let lastEnglish = null;
  let lastChinese = null;

  function renderEnglish(text) {
    // 字幕每帧都要重画，但绝大多数帧上文本并未变化。重建英文行会销毁单词
    // 节点上承载高亮的 data-active，令已选中的词失去标记、hover 定时器拿到
    // 脱离节点，因此文本未变时必须跳过。
    if (text === lastEnglish) return;
    lastEnglish = text;
    englishLine.replaceChildren();
    const words = [];
    const s = String(text || "");
    const re = /[A-Za-z]+(?:['’][A-Za-z]+)*/g;
    let cursor = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m.index > cursor) englishLine.append(document.createTextNode(s.slice(cursor, m.index)));
      const btn = el("button", "word", m[0]);
      btn.type = "button";
      btn.dataset.lookup = m[0].toLowerCase().replace(/’/g, "'");
      btn.dataset.wordIndex = String(words.length);
      btn.setAttribute("aria-label", "解释 " + m[0]);
      englishLine.append(btn);
      words.push(btn);
      cursor = m.index + m[0].length;
    }
    if (cursor < s.length) englishLine.append(document.createTextNode(s.slice(cursor)));
  }

  // meta: { officialChinese: bool, translated: bool, pending: bool }
  function renderCaption(english, chinese, meta) {
    ensureRoot();
    if (!settings.enabled || (!english && !chinese)) {
      captionStack.hidden = true;
      setNativeSubtitlesHidden(false);
      return;
    }
    renderEnglish(english);
    const chineseText = chinese || (meta && meta.pending ? "…" : "");
    if (chineseText !== lastChinese) {
      lastChinese = chineseText;
      chineseLine.textContent = chineseText;
    }
    captionStack.hidden = false;
    setNativeSubtitlesHidden(true);
    if (card && !card.hidden) {
      const official = card.querySelector(".card-official");
      if (official && !official.hidden && chinese) official.textContent = chinese;
    }
  }

  function showCardResult(payload) {
    if (!card || card.hidden) return;
    card.querySelector(".card-word").textContent = payload.word || "";
    card.querySelector(".card-phonetic").textContent = payload.phonetic || "";
    card.querySelector(".card-pos").textContent = payload.partOfSpeech || "";
    card.querySelector(".card-def").textContent = payload.definition || "";
    card.querySelector(".card-zh").textContent = payload.wordZh || payload.contextZh || "（翻译不可用）";
    card.querySelector(".card-ctx-text").textContent = payload.context || "";
    const official = card.querySelector(".card-official");
    if (payload.officialChinese) {
      official.hidden = false;
      official.textContent = "官方中文：" + payload.officialChinese;
    } else {
      official.hidden = true;
    }
    card.querySelector(".card-foot").textContent = payload.note || "";
  }

  function showCardLoading(word) {
    if (!card) return;
    card.querySelector(".card-word").textContent = word;
    card.querySelector(".card-phonetic").textContent = "";
    card.querySelector(".card-pos").textContent = "";
    card.querySelector(".card-def").textContent = "";
    card.querySelector(".card-zh").textContent = "查询中…";
    card.querySelector(".card-ctx-text").textContent = "";
    card.querySelector(".card-foot").textContent = "";
  }

  function setHudState(kind, label) {
    if (!hud) return;
    hud._dot.className = "hud-dot " + (kind || "");
    hud._label.textContent = label || "DBLens";
  }

  function showToast(text) {
    ensureRoot();
    if (!toast) return;
    toast.textContent = text;
    toast.hidden = false;
    requestAnimationFrame(() => toast.classList.add("visible"));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove("visible");
      setTimeout(() => {
        if (toast) toast.hidden = true;
      }, 180);
    }, 1800);
  }

  function setHudDetail(html) {
    if (hudPanel) hudPanel.innerHTML = html;
  }

  function setHandlers({ wordActivate, speak }) {
    onWordActivate = wordActivate;
    onSpeak = speak;
  }

  window.DBLensUI = {
    apply,
    renderCaption,
    showCardResult,
    showCardLoading,
    hideCard,
    showToast,
    setHudState,
    setHudDetail,
    setHandlers,
    get isCardOpen() {
      return Boolean(card && !card.hidden);
    }
  };
})();
