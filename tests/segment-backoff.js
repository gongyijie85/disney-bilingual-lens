"use strict";
// v2.2.9 回归：字幕分段持续失败时不得按渲染帧率重打（B1）。
// 语义对应 docs/adr/0003 的分段侧，以及 R 键必须能清除标毒。

const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("segment-backoff");
const h = install({ src: process.env.DBL_SRC, tracks: "en-only", sync: { mode: "translate" } });
const { env, sleep } = h;

(async () => {
  h.fireManifest();
  await sleep(400);
  t.ok("前置：清单与分段已被解析", env.fetchCount.manifest >= 2, env.fetchCount);

  env.vttMode = "fail";
  env.fetchCount.vtt = 0;

  // 120 帧 ≈ 按 playhead 帧率跑 2 秒。修复前这里约等于每帧一次请求。
  await h.frames(120);
  const inStormWindow = env.fetchCount.vtt;
  t.ok("B1 核心：持续失败的分段不被逐帧重打（120 帧内 ≤3 次）", inStormWindow > 0 && inStormWindow <= 3, { requests: inStormWindow });

  await sleep(2600);
  await h.frames(30);
  t.ok("B1 退避到期后会重试，不是一次性放弃", env.fetchCount.vtt > inStormWindow, { before: inStormWindow, after: env.fetchCount.vtt });

  await sleep(4200);
  await h.frames(30);
  const capped = env.fetchCount.vtt;
  t.ok("B1 连败到上限后停止重打", capped > 0 && capped <= 5, capped);
  await h.flush();
  t.ok("B1 标毒写入 lastError 供诊断，而非静默缺字", /连续 3 次失败/.test((await h.status()).lastError || ""), (await h.status()).lastError);

  // R 键是唯一自救入口：连标毒也要清，否则该键对本缺陷失效
  env.vttMode = "ok";
  env.fetchCount.vtt = 0;
  env.currentTime = 2; // 移到 cue 覆盖区，便于同时确认字幕真的回来了
  h.pressKey("KeyR");
  await sleep(900);
  await h.frames(60);
  t.ok("B1 R 键清除标毒后分段重新加载", env.fetchCount.vtt >= 1, env.fetchCount.vtt);
  await h.flush();
  const st = await h.status();
  t.ok("B1 恢复后 cue 重新可用", (st.englishCues || 0) >= 1, st.englishCues);

  process.exit(t.report() ? 0 : 1);
})();
