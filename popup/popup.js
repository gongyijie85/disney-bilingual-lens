// popup.js — 设置面板 + 实时状态
const DEFAULTS = {
  enabled: true,
  mode: "auto",
  chinese: "zh-Hans",
  englishFirst: true,
  fontSize: 26,
  bottom: 14,
  hoverEnabled: true,
  hudEnabled: true,
  subOffset: 0
};

const els = {
  enabled: document.getElementById("enabled"),
  mode: document.getElementById("mode"),
  chinese: document.getElementById("chinese"),
  englishFirst: document.getElementById("englishFirst"),
  fontSize: document.getElementById("fontSize"),
  bottom: document.getElementById("bottom"),
  subOffset: document.getElementById("subOffset"),
  hoverEnabled: document.getElementById("hoverEnabled"),
  hudEnabled: document.getElementById("hudEnabled"),
  fontSizeValue: document.getElementById("fontSizeValue"),
  bottomValue: document.getElementById("bottomValue"),
  subOffsetValue: document.getElementById("subOffsetValue"),
  statusDot: document.getElementById("statusDot"),
  statusTitle: document.getElementById("statusTitle"),
  statusDetail: document.getElementById("statusDetail")
};

function setForm(settings) {
  els.enabled.checked = Boolean(settings.enabled);
  els.mode.value = settings.mode || "auto";
  els.chinese.value = settings.chinese || "zh-Hans";
  els.englishFirst.value = String(settings.englishFirst !== false);
  els.fontSize.value = settings.fontSize || 26;
  els.bottom.value = settings.bottom || 14;
  els.subOffset.value = Number(settings.subOffset) || 0;
  els.hoverEnabled.checked = Boolean(settings.hoverEnabled);
  els.hudEnabled.checked = Boolean(settings.hudEnabled);
  updateOutputs();
}

function readForm() {
  return {
    enabled: els.enabled.checked,
    mode: els.mode.value,
    chinese: els.chinese.value,
    englishFirst: els.englishFirst.value === "true",
    fontSize: Number(els.fontSize.value),
    bottom: Number(els.bottom.value),
    subOffset: Number(els.subOffset.value) || 0,
    hoverEnabled: els.hoverEnabled.checked,
    hudEnabled: els.hudEnabled.checked
  };
}

function updateOutputs() {
  els.fontSizeValue.textContent = els.fontSize.value;
  els.bottomValue.textContent = els.bottom.value + "%";
  const off = Number(els.subOffset.value) || 0;
  els.subOffsetValue.textContent = (off >= 0 ? "+" : "") + off.toFixed(1) + "s";
}

function save() {
  updateOutputs();
  chrome.storage.sync.set(readForm());
}

for (const key of ["enabled", "mode", "chinese", "englishFirst", "hoverEnabled", "hudEnabled"]) {
  els[key].addEventListener("change", save);
}
for (const key of ["fontSize", "bottom", "subOffset"]) {
  els[key].addEventListener("input", save);
}

// ---------- 状态显示 ----------

const PHASE_KIND = {
  "official-ready": "ready",
  "translate-ready": "ready",
  "missing-english": "error",
  error: "error"
};

function showStatus(status) {
  els.statusDot.className = "";
  if (!status || !status.updatedAt) {
    els.statusDot.classList.add("warn");
    els.statusTitle.textContent = "等待 Disney 播放页…";
    els.statusDetail.textContent = "打开或刷新一部 Disney+ 影片后自动连接。";
    return;
  }
  const age = Date.now() - status.updatedAt;
  const stale = age > 120000;

  if (stale) {
    els.statusDot.classList.add("warn");
    els.statusTitle.textContent = "状态已过期";
    els.statusDetail.textContent = "请刷新当前 Disney+ 影片页面。";
    return;
  }

  const kind = PHASE_KIND[status.phase] || "warn";
  els.statusDot.classList.add(kind);
  els.statusTitle.textContent = status.message || "连接中";

  const bits = [];
  if (status.englishTrack) bits.push("英: " + status.englishTrack + " · " + status.englishCues + " 条");
  if (status.chineseTrack) bits.push("中(官方): " + status.chineseTrack + " · " + status.chineseCues + " 条");
  if (status.translateMode) bits.push("第二行: 机器翻译 · 已译 " + status.translatedCount + " 条");
  if (status.clockSource) bits.push("时钟: " + status.clockSource + " @ " + formatTime(status.videoTime));
  if (typeof status.trackOffset === "number") {
    const fmt = (v) => (v >= 0 ? "+" : "") + Number(v).toFixed(2);
    bits.push("偏移: 轴间 " + fmt(status.trackOffset) + "s · 手动 " + fmt(status.subOffset || 0) + "s");
  }
  if (status.detail) bits.push(status.detail);
  if (status.lastError) bits.push("最近错误: " + status.lastError);
  els.statusDetail.textContent = bits.join(" ｜ ") || status.detail || "等待字幕轨道…";
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return "--:--";
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return m + ":" + String(s % 60).padStart(2, "0");
}

chrome.storage.sync.get(DEFAULTS).then(setForm);
chrome.storage.local.get("dblensStatus").then((v) => showStatus(v.dblensStatus));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.dblensStatus) showStatus(changes.dblensStatus.newValue);
});
