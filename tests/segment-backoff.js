"use strict";
// v2.2.9 回归：字幕分段持续失败时不得按渲染帧率重打（B1）。
// 语义对应 docs/adr/0003 的分段侧，以及 R 键必须能清除标毒。
//
// 用虚拟时钟驱动，所以「退避期内不重打」不依赖真实计时：时间没推进就不该有
// 新请求。这既消除了慢速 CI 上的假红，也让基线对照更尖锐——修复前同一批帧
// 会打出约每帧一次请求。

const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("segment-backoff");
const h = install({ src: process.env.DBL_SRC, tracks: "en-only", sync: { mode: "translate" } });
const { env } = h;

(async () => {
  // 必须在首次加载前就置为失败：一旦某次成功，url 会进 loaded，之后所有帧
  // 都会在函数开头早退，失败分支根本没被触发（我第一版就栽在这里）。
  env.vttMode = "fail";
  h.fireManifest();
  await h.drive(8);
  t.ok("前置：清单与分段已被解析", env.fetchCount.manifest >= 2, env.fetchCount);

  const first = env.fetchCount.vtt;
  t.ok("前置：失败分段至少发起了一次请求", first >= 1, first);

  // 时间没推进 → 一次都不该再打。修复前这里约等于每帧一次。
  await h.drive(120);
  t.ok("B1 核心：虚拟时间未推进时，连打 120 帧也不再产生请求（修复前约每帧一次）",
    env.fetchCount.vtt === first, { first, after: env.fetchCount.vtt });

  h.advance(2100);
  await h.drive(3);
  t.ok("B1 越过 2s 退避后会重试，不是一次性放弃", env.fetchCount.vtt > first, { first, after: env.fetchCount.vtt });

  h.advance(4100);
  await h.drive(3);
  const afterThird = env.fetchCount.vtt;

  h.advance(120000);
  await h.drive(60);
  t.ok("B1 三次连败后标毒，即使时间大幅推进也不再重打", env.fetchCount.vtt === afterThird, { capped: afterThird, after: env.fetchCount.vtt });
  t.ok("B1 总请求数有上限（基线同窗口为 199 次）", afterThird >= 3 && afterThird <= 6, afterThird);

  await h.flush();
  t.ok("B1 标毒写入 lastError 供诊断，而非静默缺字", /连续 3 次失败/.test((await h.status()).lastError || ""), (await h.status()).lastError);

  // R 键是唯一自救入口：连标毒也要清，否则该键对本缺陷失效
  env.vttMode = "ok";
  env.fetchCount.vtt = 0;
  env.currentTime = 2; // 移到 cue 覆盖区，便于同时确认字幕真的回来了
  h.pressKey("KeyR");
  await h.drive(30);
  t.ok("B1 R 键清除标毒后分段重新加载", env.fetchCount.vtt >= 1, env.fetchCount.vtt);
  await h.flush();
  t.ok("B1 恢复后 cue 重新可用", ((await h.status()).englishCues || 0) >= 1, (await h.status()).englishCues);
  t.ok("B1 恢复后字幕真的渲染出来了", env.captions.some((c) => c.en === "Hello there my friend"), env.captions.slice(-1)[0]);

  process.exit(t.report() ? 0 : 1);
})();
