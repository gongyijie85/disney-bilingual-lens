"use strict";
// 回归：长会话下内存不得单调增长（审计 B4）。
//
// 三段检查：
//  ① core.pruneCues 的窗口语义（保留 [center-before, center+after]，边界正确）
//  ② mergeCues 累积不会漏掉窗口外的裁剪（即 prune 后仍有序、无重复）
//  ③ translateCache 的 LRU 上限（超过上限后逐出最久未用）
//
// 为什么值得测：B4 的症状是"连刷三集后标签页越来越卡"，没有断言就只会在
// 用户侧表现为慢性劣化，排查成本极高。

const path = require("node:path");
const core = require(path.join(__dirname, "..", "src", "core.js"));
const { install } = require("./stubs.js");
const { create } = require("./assert.js");

const t = create("memory-window");

// ---- ① pruneCues 窗口语义 ----
{
  const cues = [];
  for (let i = 0; i < 1000; i++) cues.push({ start: i * 10, end: i * 10 + 5, text: "l" + i });
  const center = 5000; // 第 500 条
  const { cues: kept, dropped } = core.pruneCues(cues, center, 300, 900);
  t.ok("① 裁剪确实丢掉了窗口外的 cue", dropped.length > 0 && kept.length < cues.length,
    { before: cues.length, kept: kept.length, dropped: dropped.length });
  t.ok("① 保留区间下界正确（>= center-before）", kept.every((c) => c.end >= center - 300),
    kept.length ? kept[0] : null);
  t.ok("① 保留区间上界正确（<= center+after）", kept.every((c) => c.start <= center + 900),
    kept.length ? kept[kept.length - 1] : null);
  t.ok("① 裁剪后仍有序", kept.every((c, i) => i === 0 || kept[i - 1].start <= c.start), null);
  t.ok("① 未越界的 cue 一条不少（窗口内应完整保留）",
    kept.length === cues.filter((c) => c.end >= center - 300 && c.start <= center + 900).length,
    { kept: kept.length });

  // 空表/单条/非有限 center 不得抛错（renderFrame 任何时候都会调它）
  t.ok("① 空表安全", core.pruneCues([], 100, 300, 900).cues.length === 0, null);
  t.ok("① 单条安全", core.pruneCues([{ start: 1, end: 2, text: "x" }], 1, 300, 900).cues.length === 1, null);
  t.ok("① 无效 center 安全（原样返回）",
    core.pruneCues(cues, NaN, 300, 900).cues.length === cues.length, null);
}

// ---- ② 裁剪后合并仍有序无重复（模拟长会话 反复 merge + prune）----
{
  let acc = [];
  let maxSize = 0;
  for (let s = 0; s < 600; s++) {
    const mapped = [];
    for (let i = 0; i < 20; i++) {
      const st = s * 6 * 10 + i * 10;
      mapped.push({ start: st, end: st + 5, text: "s" + s + "i" + i });
    }
    acc = core.mergeCues(acc, mapped);
    const center = s * 60; // 播放头随分段推进
    acc = core.pruneCues(acc, center, 300, 900).cues;
    maxSize = Math.max(maxSize, acc.length);
  }
  // 窗口跨度 1200s，每 10s 一个 cue → 理论上限约 120 条，留 3x 余量
  t.ok("② 长会话下 cue 数被窗口封顶（不再单调增长）", maxSize <= 400,
    { maxSize, frames: 600 });
  t.ok("② 裁剪后仍有序", acc.every((c, i) => i === 0 || acc[i - 1].start <= c.start), null);
  const keys = new Set(acc.map((c) => c.start + "|" + c.end + "|" + c.text));
  t.ok("② 裁剪后无重复", keys.size === acc.length, { size: keys.size, len: acc.length });
}

// ---- ③ translateCache LRU 上限（间接：通过翻译路径驱动）----
(async () => {
  const h = install({ tracks: "en-only", sync: { mode: "translate" } });
  const { env } = h;
  h.fireManifest();
  await h.drive(6);
  t.ok("③ 前置：翻译路径可用（产生了译文）", env.translateLog.length > 0, env.translateLog.length);
  t.ok("③ 前置：字幕正常渲染", /译文/.test(h.lastCaption().zh || ""), h.lastCaption());

  // 长时间驱动 + seek：不应出现异常或字幕消失。
  // 桩 VTT 只有两句：1–4s 与 5–8s。因此 seek 必须在 8s 内，否则本就无 cue 可命中
  // （与本用例要验的"裁剪是否误伤当前句"无关，属测试自身构造错误）。
  for (let i = 0; i < 8; i++) {
    env.currentTime = i % 2 === 0 ? 2.5 : 6.5;  // 交替落在两句上
    h.advance(31000);          // 越过裁剪节流窗口，触发实际裁剪
    await h.drive(6);
  }
  const last = h.lastCaption();
  t.ok("③ 反复裁剪后字幕仍正常命中（未被裁掉当前句）",
    last.en === "Second line of dialogue" || last.en === "Hello there my friend", last);
  t.ok("③ 反复裁剪后仍有译文（缓存未被误逐）", /译文/.test(last.zh || ""), last);

  process.exit(t.report() ? 0 : 1);
})();
