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
  statusDetail: document.getElementById("statusDetail"),
  permCard: document.getElementById("permCard"),
  permDetail: document.getElementById("permDetail"),
  permGrant: document.getElementById("permGrant"),
  permResult: document.getElementById("permResult")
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
  if (status.clockSource) {
    const hasGlobalTime = Number.isFinite(status.globalTime);
    const source = hasGlobalTime ? status.clockSource : "video";
    const time = hasGlobalTime ? status.globalTime : status.videoTime;
    bits.push("时钟: " + source + " · " + (hasGlobalTime ? "整集 " : "分段 ") + formatTime(time));
  }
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

// ---------- 自定义端点的主机权限（O8 闭环的第 3 步：给用户一个入口）----------
//
// 为什么必须有这一段：MV3 下跨域请求受 host 权限约束。用户配置了自建翻译端点却
// 未授权时，fetch 会被拦截；异常又被回退链吞掉继续用 gtx —— 结果是"明明配了却
// 没生效"，且界面上**没有任何线索**。后台侧已把这种情况写成 dblensEnginePending，
// 这里负责把它变成一句人话 + 一个可点的按钮。
// 约束：permissions.request 必须由用户手势触发，故只能放在按钮点击里。
const PENDING_KEY = "dblensEnginePending";

function showPending(pending) {
  const origins = (pending && pending.origins) || [];
  if (!pending || !origins.length) {
    els.permCard.hidden = true;
    return;
  }
  els.permCard.hidden = false;
  els.permDetail.textContent = "已配置 " + (pending.endpoint || "自定义端点") +
    "，但尚未获得访问权限，因此仍在使用内置引擎。点击下方按钮授权后才会生效。";
  els.permResult.hidden = true;
}

// 注意：必须在**这里**直接调用 permissions.request，不能转发给后台去做。
// Chrome 要求该函数在用户手势期间调用；手势不会跨越 sendMessage 传到
// Service Worker，经后台转发会报 "Must be handling a user gesture"。
async function grantPermission() {
  els.permGrant.disabled = true;
  els.permResult.hidden = true;
  try {
    const T = window.DBLensTranslate;
    if (!T) throw new Error("translate-core 未加载");

    const bag = await chrome.storage.sync.get("dblensEngine");
    const custom = (bag && bag.dblensEngine && bag.dblensEngine.custom) || null;
    const origins = T.requiredOrigins({ custom });
    if (!origins.length) throw new Error("端点地址不是合法的 https URL");

    const granted = await chrome.permissions.request({ origins });
    if (!granted) {
      els.permResult.textContent = "未授权：你拒绝了访问权限，自定义端点不会被使用。";
      els.permResult.className = "perm-result error";
      els.permResult.hidden = false;
      return;
    }
    els.permResult.textContent = "已授权 " + origins.join("、") + "，自定义端点即将生效。";
    els.permResult.className = "perm-result ok";
    els.permCard.hidden = true;
    await chrome.storage.local.remove(PENDING_KEY);
  } catch (e) {
    els.permResult.textContent = "授权失败：" + ((e && e.message) || String(e));
    els.permResult.className = "perm-result error";
    els.permResult.hidden = false;
  } finally {
    els.permGrant.disabled = false;
  }
}

els.permGrant.addEventListener("click", grantPermission);

chrome.storage.sync.get(DEFAULTS).then(setForm);
chrome.storage.local.get("dblensStatus").then((v) => showStatus(v.dblensStatus));
chrome.storage.local.get(PENDING_KEY).then((v) => showPending(v[PENDING_KEY]));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.dblensStatus) showStatus(changes.dblensStatus.newValue);
  if (area === "local" && changes[PENDING_KEY]) showPending(changes[PENDING_KEY].newValue);
});
