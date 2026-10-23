"use strict";
// v2.2.8 回归：双语模式 / 简繁切换即时生效（B3），以及翻译失败不得被写成
// 永久终态（B2）。语义对应 docs/adr/0003。
//
// 全部退避判断走虚拟时钟（见 stubs.js）：时间没推进就绝不该有新请求，
// 因此「退避期内不重打」是确定性断言，不再依赖真实 sleep，也就不会在
// 慢速 CI runner 上因定时器饥饿而假红。
//
// 注意 mode 切换后才走翻译分支：桩里的 master 含官方中文轨，mode=auto 时
// 本就不该发翻译请求，那样断言会测到空气。

const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("settings-and-retry");
const h = install({ src: process.env.DBL_SRC });
const { env } = h;

(async () => {
  h.fireManifest();
  await h.drive(8);
  await h.flush();

  // ---- B3：模式切换 ----
  const status0 = await h.status();
  t.ok("前置：官方中文轨存在时走的是官方双语", status0.translateMode === false, status0.translateMode);
  t.ok("前置：官方双语阶段不应发出任何翻译请求", env.translateLog.length === 0, env.translateLog.length);

  await h.setSync({ mode: "translate" });
  await h.drive(10);
  t.ok("B3 切到「始终机器翻译」后立即发起翻译（此前需刷新页面）", env.translateLog.length > 0, env.translateLog.length);
  t.ok("请求带上当前语言偏好", env.translateLog.every((r) => r.preference === "zh-Hans"), env.translateLog[0]);
  await h.drive(10);
  t.ok("译文渲染出来了", /译文-zh-Hans/.test(h.lastCaption().zh), h.lastCaption());

  // ---- B3：简繁切换要作废旧语言缓存 ----
  env.translateBehaviour = "notok";
  env.translateLog.length = 0;
  await h.setSync({ chinese: "zh-Hant" });
  await h.drive(10);
  const firstRound = env.translateLog.length;
  t.ok("B3 切简繁后以新语言重新发起（旧缓存已作废）", firstRound > 0 && env.translateLog.every((r) => r.preference === "zh-Hant"), { firstRound, sample: env.translateLog[0] });

  // ---- B2：失败进入退避，而非终态 ----
  const beforeBurst = env.translateLog.length;
  await h.drive(80);
  t.ok("B2 虚拟时间未推进时，连打 80 帧也不产生任何新请求", env.translateLog.length === beforeBurst, { before: beforeBurst, after: env.translateLog.length });

  h.advance(2100);
  await h.drive(8);
  t.ok("B2 越过 2s 退避后会重试（不是一次性放弃）", env.translateLog.length > beforeBurst, { before: beforeBurst, after: env.translateLog.length });

  h.advance(4100);
  env.translateBehaviour = "ok";
  env.translateLog.length = 0;
  await h.drive(12);
  t.ok("B2 失败被重试并最终出译文（此前一次抖动即整集静默）", env.translateLog.length > 0 && /译文-zh-Hant/.test(h.lastCaption().zh), { retried: env.translateLog.length, zh: h.lastCaption().zh });

  // ---- B2：reject 分支，对应 MV3 Service Worker 被回收 ----
  env.translateBehaviour = "reject";
  await h.setSync({ chinese: "zh-Hans" });
  await h.drive(10);
  env.translateBehaviour = "ok";
  h.advance(2100);
  await h.drive(12);
  t.ok("B2 reject 不当终态，恢复后仍能出译文", /译文-zh-Hans/.test(h.lastCaption().zh), h.lastCaption());

  // ---- B2：连败后进入冷却（而非永久标毒），且失败必须可见 ----
  // 语义变更说明：修复前连败 3 次即 cacheSet(text,"")，把失败压成"确认无译文"的
  // 终态，从此该句整集不再出中文。正确语义是"失败保持未决"——不写缓存，但拉长
  // 重试间隔，播放头再次经过时仍有机会成功。本段据此重写。
  env.translateBehaviour = "notok";
  await h.setSync({ chinese: "zh-Hant" });
  env.translateLog.length = 0;
  await h.drive(10);            // 第 1 次
  h.advance(2100); await h.drive(6);   // 第 2 次
  h.advance(4100); await h.drive(6);   // 第 3 次 → 进入 60s 冷却
  const afterThree = env.translateLog.length;
  t.ok("B2 连败 3 次后请求次数有上限（不是按帧重打）", afterThree > 0 && afterThree <= 12, afterThree);

  // 冷却期内（不足 60s）不应重打
  h.advance(30000); await h.drive(40);
  t.ok("B2 冷却期内不重打", env.translateLog.length === afterThree,
    { at: afterThree, after: env.translateLog.length });

  await h.flush();
  t.ok("B2 持续失败会写入 lastError 而非静默空白",
    /翻译第 \d+ 次失败/.test((await h.status()).lastError || ""), (await h.status()).lastError);

  // 核心修复：失败**不是**终态。越过冷却后必须允许重试，且上游恢复时应能出译文。
  h.advance(61000); await h.drive(6);
  t.ok("B2 核心：越过冷却后仍会重试（失败未被固化为终态）",
    env.translateLog.length > afterThree, { at: afterThree, after: env.translateLog.length });

  env.translateBehaviour = "ok";
  h.advance(61000); await h.drive(10);
  t.ok("B2 核心：上游恢复后该句仍能出译文（旧实现此句整集永久空白）",
    /译文-zh-Hant/.test(h.lastCaption().zh || ""), h.lastCaption());

  process.exit(t.report() ? 0 : 1);
})();
