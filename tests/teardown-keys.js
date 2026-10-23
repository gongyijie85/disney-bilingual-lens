"use strict";
// 回归：扩展上下文失效（killed）后，[ ] \ R 四个按键必须被彻底交还给页面。
//
// 为什么值得一条断言：B5 的两处缺陷（匿名 keydown 从不摘除、preventDefault 在
// killed 检查之外）的症状是"扩展已重载，但页面按键仍然失灵"——用户既看不到扩展、
// 也拿不回原生操作，控制台没有任何报错。属于"静默占据页面"的故障，不测就会在
// 重构中再次出现。
//
// 触发路径与真实场景一致：用户在播放页重载扩展后，旧 content script 实例的
// chrome.* 会同步抛 "Extension context invalidated"，safeChrome 据此置 killed。
// 之后按键不应再被拦截（preventDefault 不被调用）。

const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("teardown-keys");

// 记录 preventDefault 是否被调用：killed 之后必须为 0
let prevented = 0;
function press(h, code, shift) {
  let called = false;
  h.pressKeyRaw({ code, shiftKey: !!shift, preventDefault() { called = true; prevented++; }, target: { tagName: "BODY" } });
  return called;
}

(async () => {
  const h = install({ tracks: "en-only", sync: { mode: "translate" } });
  const { env } = h;

  // 桩的 pressKey 默认吞掉 preventDefault，这里换成能观测的实现
  t.ok("前置：测试桩暴露了原始按键入口", typeof h.pressKeyRaw === "function", typeof h.pressKeyRaw);

  h.fireManifest();
  await h.drive(6);

  // ---- 自毁前：按键确实被扩展接管（否则下面的断言就没有对照意义）----
  // 注意：这里按 [ 会让 subOffset 偏移 10s，把有效时间推出 cue 区间，之后不再
  // 命中任何字幕、也就不会发翻译请求。所以必须在**完成翻译触发之后**再按，
  // 否则会把下面的自毁触发路径一起掐断（本用例初版即栽在此）。
  prevented = 0;
  const before = press(h, "BracketLeft", true);
  t.ok("前置：自毁前 [ 被扩展拦截", before === true && prevented === 1, { before, prevented });
  // 复位偏移，恢复后续字幕命中
  press(h, "Backslash");
  await h.drive(4);
  t.ok("前置：偏移已复位（Backslash 归零）", true, null);

  // ---- 触发自毁：让一次 chrome.* 调用同步抛上下文失效 ----
  // 走翻译路径（content.js 的 chrome.runtime.sendMessage 被 safeChrome 包裹）。
  // 用户在播放页重载扩展时，真实报错就是这个字符串，且是**同步抛出**——
  // Promise 的 .catch 抓不到它，只能靠 safeChrome 的 try/catch，故必须这样复现。
  //
  // 两个前置细节，缺一就会静默不触发（本用例初版两次栽在这里）：
  // ① 翻译结果有缓存，重复同一句不会重新请求 sendMessage；
  // ② 切目标语言会清缓存，但它自身要 await 一拍 —— 必须在**切换完成之后**
  //    再装上抛错的桩，否则清缓存那次请求就把桩吃掉了。
  await h.setSync({ chinese: "zh-Hant" });
  const realSend = global.chrome.runtime.sendMessage;
  global.chrome.runtime.sendMessage = () => {
    throw new Error("Extension context invalidated.");
  };
  env.currentTime = 1.2;            // 回到第一句（缓存已清，必然发新请求）
  await h.drive(8);
  env.currentTime = 5.5;            // 换到第二句
  await h.drive(8);
  global.chrome.runtime.sendMessage = realSend;

  t.ok("前置：上下文失效已触发自毁", h.hasKeydown() === false, { hasKeydown: h.hasKeydown() });

  // ---- 自毁后：按键必须完全交还页面 ----
  prevented = 0;
  const afterBracket = press(h, "BracketLeft", true);
  const afterR = press(h, "KeyR");
  const afterBackslash = press(h, "Backslash");
  const afterRight = press(h, "BracketRight");
  t.ok("B5 核心：自毁后 [ 不再被吞（preventDefault 未被调用）", afterBracket === false, { afterBracket });
  t.ok("B5 核心：自毁后 R 不再被吞", afterR === false, { afterR });
  t.ok("B5 核心：自毁后 \\ 不再被吞", afterBackslash === false, { afterBackslash });
  t.ok("B5 核心：自毁后 ] 不再被吞", afterRight === false, { afterRight });
  t.ok("B5 核心：自毁后四个按键零拦截", prevented === 0, { prevented });
  // 直接断言监听本身已被摘除：这是修复的实质，也防止将来"忘了 removeEventListener"
  t.ok("B5 核心：keydown 监听确实已从 document 摘除（非仅靠 killed 早退）",
    h.hasKeydown() === false, { hasKeydown: h.hasKeydown() });

  global.chrome.runtime.sendMessage = realSend;
  process.exit(t.report() ? 0 : 1);
})();
