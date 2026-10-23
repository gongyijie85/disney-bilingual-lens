"use strict";
// 翻译恢复回归：真实 content.js + 本机桩，不访问翻译服务。
const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("translation-recovery");
const intervals = [];
const realSetInterval = global.setInterval;
global.setInterval = (fn, ms) => {
  intervals.push({ fn, ms });
  return realSetInterval(fn, ms);
};
const h = install({ src: process.env.DBL_SRC, tracks: "en-only", sync: { mode: "translate" } });
const { env } = h;
const sendMessage = global.chrome.runtime.sendMessage;

async function status() {
  // 不推进虚拟时钟，避免把“立即重试”误测成退避到期后重试。
  await h.setSync({ fontSize: env.syncStore.fontSize });
  return h.status();
}

(async () => {
  env.translateBehaviour = "notok";
  h.fireManifest();
  await h.drive(10);
  const first = env.translateLog.length;
  t.ok("前置：翻译失败确实已发生", first > 0 && /翻译第 1 次失败/.test((await status()).lastError || ""), await h.status());
  await h.drive(20);
  h.advance(1999);
  await h.drive(4);
  t.ok("恢复操作前仍遵守首次 2 秒退避", env.translateLog.length === first, { first, after: env.translateLog.length });
  h.advance(1);
  await h.drive(4);
  const second = env.translateLog.length;
  t.ok("2 秒到期后正常重试", second > first, { first, second });
  h.advance(3999);
  await h.drive(4);
  t.ok("第二次失败仍遵守 4 秒退避", env.translateLog.length === second, { second, after: env.translateLog.length });
  h.advance(1);
  await h.drive(4);
  const third = env.translateLog.length;
  t.ok("4 秒到期后进入第三次尝试", third > second, { second, third });
  h.advance(59999);
  await h.drive(4);
  t.ok("三次失败后仍保留 60 秒冷却", env.translateLog.length === third, { third, after: env.translateLog.length });

  env.translateBehaviour = "ok";
  h.pressKey("KeyR");
  await h.drive(20);
  t.ok("R 清除翻译冷却并立即重新请求", env.translateLog.length > third, { third, after: env.translateLog.length });
  t.ok("R 后服务恢复时立即显示中文", /译文-zh-Hans/.test(h.lastCaption().zh || ""), h.lastCaption());

  const beforeCachedReset = env.translateLog.length;
  env.translateBehaviour = "notok";
  h.pressKey("KeyR");
  await h.drive(10);
  t.ok("R 保留成功译文缓存，服务再次失败也不重复请求", env.translateLog.length === beforeCachedReset && /译文-zh-Hans/.test(h.lastCaption().zh || ""), { before: beforeCachedReset, after: env.translateLog.length, caption: h.lastCaption() });
  env.translateBehaviour = "ok";

  // 先恢复基线，确保 R 测试失败时也能继续独立检查后面的恢复行为。
  h.advance(61000);
  await h.drive(6);
  env.translateBehaviour = "notok";
  await h.setSync({ chinese: "zh-Hant" });
  await h.drive(6);
  const beforeSwitch = env.translateLog.length;
  env.translateBehaviour = "ok";
  await h.setSync({ chinese: "zh-Hans" });
  await h.drive(6);
  const afterSwitch = env.translateLog.slice(beforeSwitch);
  t.ok("失败后切目标语言立即请求，不继承旧语言退避", afterSwitch.length > 0 && afterSwitch.every(r => r.preference === "zh-Hans"), afterSwitch);
  t.ok("目标语言切换后显示新语言译文", /译文-zh-Hans/.test(h.lastCaption().zh || ""), h.lastCaption());

  h.advance(61000);
  await h.drive(6);
  env.translateBehaviour = "notok";
  await h.setSync({ chinese: "zh-Hant" });
  await h.drive(6);
  const ownError = (await status()).lastError;
  t.ok("自身恢复用例前置：存在翻译错误", /翻译第 \d+ 次失败/.test(ownError || ""), ownError);
  env.translateBehaviour = "ok";
  h.advance(2100);
  await h.drive(6);
  t.ok("同句成功后清除自身已恢复翻译错误", !(await status()).lastError && /译文-zh-Hant/.test(h.lastCaption().zh || ""), { status: await h.status(), caption: h.lastCaption() });

  // 当前句成功不能抹掉另一句仍未恢复的翻译错误。
  let finishCurrent;
  global.chrome.runtime.sendMessage = message => {
    if (message.type !== "translate-text") return sendMessage(message);
    env.translateLog.push({ text: message.text, preference: message.preference });
    if (message.text.startsWith("Hello")) return new Promise(resolve => { finishCurrent = resolve; });
    return Promise.resolve({ ok: false, error: "prefetch remains offline" });
  };
  await h.setSync({ chinese: "zh-Hans" });
  await h.drive(6);
  const otherTranslationError = (await status()).lastError;
  t.ok("其他句错误用例前置：当前句在途且预取句失败", typeof finishCurrent === "function" && /prefetch remains offline/.test(otherTranslationError || ""), otherTranslationError);
  if (finishCurrent) finishCurrent({ ok: true, translation: "当前句已恢复" });
  await h.drive(6);
  t.ok("当前句成功保留另一句未恢复的翻译错误", (await status()).lastError === otherTranslationError, { before: otherTranslationError, after: (await h.status()).lastError });

  // 用真实 render 守卫写入无关错误，再完成同句的恢复响应。
  global.chrome.runtime.sendMessage = sendMessage;
  env.translateBehaviour = "notok";
  await h.setSync({ chinese: "zh-Hant" });
  await h.drive(6);
  let finishRecovered;
  global.chrome.runtime.sendMessage = message => {
    if (message.type !== "translate-text") return sendMessage(message);
    return new Promise(resolve => {
      if (message.text.startsWith("Hello")) finishRecovered = resolve;
    });
  };
  h.advance(2100);
  await h.drive(6);
  const render = intervals.filter(timer => timer.ms === 500).at(-1);
  const renderCaption = global.DBLensUI.renderCaption;
  global.DBLensUI.renderCaption = () => { throw new Error("independent render failure"); };
  if (render) render.fn();
  global.DBLensUI.renderCaption = renderCaption;
  const independentError = (await status()).lastError;
  t.ok("无关错误用例前置：真实 render 守卫记录独立故障", typeof finishRecovered === "function" && /\[render\] independent render failure/.test(independentError || ""), independentError);
  if (finishRecovered) finishRecovered({ ok: true, translation: "本句恢复成功" });
  await h.drive(6);
  t.ok("同句翻译恢复保留随后发生的无关错误", (await status()).lastError === independentError, { before: independentError, after: (await h.status()).lastError });

  // HUD 只展示前 40 字，相同前缀的两句仍必须独立归属错误。
  const fetchFixture = global.fetch;
  const sharedPrefix = "This is the same long subtitle prefix repeated in both lines ";
  global.fetch = async url => {
    const result = await fetchFixture(url);
    if (!String(url).endsWith(".vtt")) return result;
    return { ...result, text: async () => String(await result.text())
      .replace("Hello there my friend", sharedPrefix + "A")
      .replace("Second line of dialogue", sharedPrefix + "B") };
  };
  global.chrome.runtime.sendMessage = sendMessage;
  env.translateBehaviour = "notok";
  h.pressKey("KeyR");
  await h.drive(10);
  const sharedError = (await status()).lastError;
  let finishSharedFirst;
  let secondPending = false;
  global.chrome.runtime.sendMessage = message => new Promise(resolve => {
    if (message.text === sharedPrefix + "A") finishSharedFirst = resolve;
    if (message.text === sharedPrefix + "B") secondPending = true;
  });
  h.advance(2100);
  await h.drive(6);
  t.ok("相同前缀用例前置：两句失败后重试均在途", typeof finishSharedFirst === "function" && secondPending && String(sharedError).endsWith(sharedPrefix.slice(0, 40)), sharedError);
  if (finishSharedFirst) finishSharedFirst({ ok: true, translation: "第一句已恢复" });
  await h.drive(6);
  t.ok("相同 40 字前缀的第一句成功不误清第二句错误", (await status()).lastError === sharedError, { before: sharedError, after: (await h.status()).lastError, secondPending });

  process.exit(t.report() ? 0 : 1);
})().catch(error => {
  console.error("translation-recovery:", error);
  process.exit(1);
}).finally(() => { global.setInterval = realSetInterval; });
