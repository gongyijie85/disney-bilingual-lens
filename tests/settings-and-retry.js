"use strict";
// v2.2.8 回归：双语模式 / 简繁切换即时生效（B3），以及翻译失败不得被写成
// 永久终态（B2）。用例语义对应 docs/adr/0003。
//
// 注意 mode 全程保持 "translate"：桩里的 master 含官方中文轨，mode=auto 时
// 本就不该走翻译分支，那样断言会测到空气。

const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("settings-and-retry");
// 以默认 mode=auto 启动：桩里的 master 有官方中文轨，此时不该发翻译请求。
// 随后再切到 translate —— 「切换后立即生效」正是本用例要回归的行为。
const h = install({ src: process.env.DBL_SRC });
const { env, sleep } = h;

(async () => {
  h.fireManifest();
  await sleep(1500);

  // ---- B3：模式切换 ----
  const status0 = await h.status();
  t.ok("前置：官方中文轨存在时走的是官方双语", status0.translateMode === false, status0.translateMode);
  t.ok("前置：官方双语阶段不应发出任何翻译请求", env.translateLog.length === 0, env.translateLog.length);

  await h.setSync({ mode: "translate" });
  await sleep(1500);
  t.ok("B3 切到「始终机器翻译」后立即发起翻译（此前需刷新页面）", env.translateLog.length > 0, env.translateLog.length);
  t.ok("请求带上当前语言偏好", env.translateLog.every((r) => r.preference === "zh-Hans"), env.translateLog[0]);
  t.ok("译文渲染出来了", /译文-zh-Hans/.test(h.lastCaption().zh), h.lastCaption());

  // ---- B3：简繁切换要作废旧语言缓存 ----
  env.translateBehaviour = "notok";
  env.translateLog.length = 0;
  await h.setSync({ chinese: "zh-Hant" });
  await sleep(1500);
  const firstRound = env.translateLog.length;
  t.ok("B3 切简繁后以新语言重新发起（旧缓存已作废）", firstRound > 0 && env.translateLog.every((r) => r.preference === "zh-Hant"), { firstRound, sample: env.translateLog[0] });

  // ---- B2：失败走退避，不写终态 ----
  await sleep(1200);
  t.ok("B2 首次退避（2s）内不连续重打", env.translateLog.length <= firstRound + 2, { now: env.translateLog.length, firstRound });

  env.translateBehaviour = "ok";
  env.translateLog.length = 0;
  await sleep(5000);
  t.ok("B2 失败被重试并最终出译文（此前一次抖动即整集静默）", env.translateLog.length > 0 && /译文-zh-Hant/.test(h.lastCaption().zh), { retried: env.translateLog.length, zh: h.lastCaption().zh });

  // ---- B2：reject 分支，对应 MV3 Service Worker 被回收 ----
  env.translateBehaviour = "reject";
  await h.setSync({ chinese: "zh-Hans" });
  await sleep(1500);
  env.translateBehaviour = "ok";
  env.translateLog.length = 0;
  await sleep(5000);
  t.ok("B2 reject 不当终态，恢复后仍能出译文", /译文-zh-Hans/.test(h.lastCaption().zh), h.lastCaption());

  // ---- B2：连败到上限后停止，且必须可见 ----
  env.translateBehaviour = "notok";
  await h.setSync({ chinese: "zh-Hant" });
  env.translateLog.length = 0;
  for (let i = 0; i < 12; i++) await sleep(900);
  t.ok("B2 持续失败会写入 lastError 而非静默空白", /翻译连续 3 次失败/.test((await h.status()).lastError || ""), (await h.status()).lastError);
  t.ok("B2 标毒后有上限，不会无限重打", env.translateLog.length > 0 && env.translateLog.length <= 12, env.translateLog.length);

  process.exit(t.report() ? 0 : 1);
})();
