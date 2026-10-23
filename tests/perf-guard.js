"use strict";
// 性能守卫：防止热路径在后续重构中悄悄退化。
//
// 为什么需要它：2026-09-15 的优化（mergeCues 增量归并）把一集的主线程
// 卡顿从 ~1044ms 降到 ~47ms，但这类收益极易被"顺手改回全量去重"抹掉，
// 而症状只在用户侧表现为"卡"，不会有断言变红。所以把上界写进 CI。
//
// 断言口径：只对**固定输入**断言**宽上界**（当前值的 2~4 倍），
// 目的是拦"数量级退化"（1.0x vs 25x），不是精确计时——CI 机器性能抖动
// 很大，收紧上界只会制造假红。

const path = require("node:path");
const core = require(path.join(__dirname, "..", "src", "core.js"));

const failures = [];
const passes = [];

function check(name, ok, detail) {
  if (ok) passes.push(name + (detail ? "  (" + detail + ")" : ""));
  else failures.push(name + (detail ? "  (" + detail + ")" : ""));
}

function mkSeg(base, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const st = base + i * 2;
    out.push({ start: st, end: st + 1.8, text: "line " + (base + i) });
  }
  return out;
}

// ---------- 1. mergeCues 累计耗时的量级守卫 ----------
// 450 段 ≈ 一集 45 分钟、每 6 秒一分段。当前实测约 47ms。
// 若退化回全量 dedupeCues，实测约 1044ms → 必然触发。
const SEGS = 450, PER_SEG = 40, BUDGET_MS = 300;
{
  let cues = [];
  const t0 = process.hrtime.bigint();
  for (let s = 0; s < SEGS; s++) cues = core.mergeCues(cues, mkSeg(s * PER_SEG * 2, PER_SEG));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(
    "mergeCues 累计耗时在量级预算内",
    ms < BUDGET_MS,
    `${SEGS} 段 ${ms.toFixed(1)}ms < ${BUDGET_MS}ms，最终 ${cues.length} cues`
  );
}

// ---------- 2. 与全量实现的等价性（随机时序）----------
// 这是防"为了快而改坏语义"的核心断言。
{
  const rnd = (n) => Math.floor(Math.random() * n);
  const keyOf = (x) => x.map((c) => c.start.toFixed(2) + "|" + c.end.toFixed(2) + "|" + c.text).sort().join(";");
  let mismatches = 0;
  for (let t = 0; t < 1000; t++) {
    const n = rnd(30), m = rnd(30);
    const pool = [];
    for (let i = 0; i < n + m; i++) {
      const s = rnd(20) * 2;
      pool.push({ start: s, end: s + 1 + rnd(3), text: "t" + rnd(12) });
    }
    const existing = core.dedupeCues(pool.slice(0, n));
    const incoming = pool.slice(n);
    const mine = core.mergeCues(existing, incoming);
    const ref = core.dedupeCues(existing.concat(incoming));
    if (keyOf(mine) !== keyOf(ref)) mismatches++;
  }
  check("mergeCues 与全量 dedupeCues 语义等价", mismatches === 0, `1000 组随机时序，${mismatches} 组不一致`);
}

// ---------- 3. 乱序到达（seek）下的有序性与无重复 ----------
{
  const rnd = (n) => Math.floor(Math.random() * n);
  let bad = 0;
  for (let t = 0; t < 200; t++) {
    const segs = [];
    for (let s = 0; s < 25; s++) {
      const cues = [];
      const cnt = 5 + rnd(20);
      for (let i = 0; i < cnt; i++) {
        const st = s * 60 + Math.random() * 50;
        cues.push({ start: +st.toFixed(2), end: +(st + 1 + Math.random() * 3).toFixed(2), text: "s" + s + "l" + i });
      }
      segs.push(cues);
    }
    const order = segs.slice().sort(() => Math.random() - 0.5);
    let acc = [];
    for (const cues of order) acc = core.mergeCues(acc, cues);
    for (let i = 1; i < acc.length; i++) if (acc[i].start < acc[i - 1].start) { bad++; break; }
    const keys = new Set(acc.map((c) => c.start.toFixed(2) + "|" + c.end.toFixed(2) + "|" + c.text));
    if (keys.size !== acc.length) bad++;
  }
  check("乱序到达时有序列唯一", bad === 0, `200 组 seek 场景，${bad} 组异常`);
}

// ---------- 4. cueAt 必须是次线性（防止被改回线性扫描）----------
{
  const mk = (n) => { const o = []; for (let i = 0; i < n; i++) o.push({ start: i * 2, end: i * 2 + 1.8, text: "l" + i }); return o; };
  const time = (n, iters) => {
    const cues = mk(n);
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < iters; i++) core.cueAt(cues, (i * 7) % (n * 2));
    return Number(process.hrtime.bigint() - t0) / iters;
  };
  const small = time(1000, 20000), large = time(12000, 20000);
  // 二分：N 增 12 倍，耗时基本不变（<4x）。线性扫描会接近 12x。
  const ratio = large / Math.max(small, 1);
  check("cueAt 保持次线性（二分未被改回线性）", ratio < 4, `N 增 12 倍，耗时比 ${ratio.toFixed(2)}x`);
}

console.log("");
for (const p of passes) console.log("  ok    " + p);
for (const f of failures) console.log("  FAIL  " + f);
console.log("\nperf-guard: " + passes.length + " passed, " + failures.length + " failed");

if (failures.length) process.exit(1);
