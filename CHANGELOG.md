# 更新日志

## 2.2.6（2026-09-09）

- 修复：换集后旧字幕轨的 30s 清单重拉定时器未清除，旧轨道 URL 被永久重拉（资源泄漏）
- 安全：HUD 诊断面板拼接 innerHTML 前对轨道名 / 错误信息 / 清单 URL 做 HTML 转义
- 修复：查词卡"当前语境"行补传当前英文原句（此前恒为空）
- 精简：background.js 移除未使用的 core.js 加载（importScripts + 未引用变量）
- 精简：core.js 移除无任何调用方的 splitWords / WORD_RE
- 精简：版本号统一读取 manifest.json，移除 content.js 两处硬编码
- 精简：删除不可达的 settings.mode === "off" 分支条件
- 文档：README 自测断言数更正为 41 项；core.js 头注释更正加载位置说明
- 验证：node test-core.js 41 项断言全部通过

## 2.2.5（2026-09-02）

- Disney 页面播放器 API 主时钟：改读 `mediaPlayer.timeline.info.playheadPositionMs` 整集位置；MAIN world 在 playhead 变化时经动画帧转发、隔离 world 立即渲染；严格使用原始样本不做外推，正常播放禁止小幅倒退，真实拖动立即接受

## 2.2.4（2026-09-01）

- 拖动后整集时钟重定位：优先读取 Disney 无障碍整集毫秒时钟，跨分段跳转后立即重建「分段时间 → 整集字幕时间」偏移；正常播放仍由媒体帧时钟驱动

## 2.2.3（2026-09-01）

- 整秒进度条修正：整秒 `aria-valuenow` 仅用于粗定位与跳转检测，不参与亚秒偏移校准；进度条提供小数值时才参与精细校准

## 2.2.2（2026-09-01）

- 帧级刷新：`requestVideoFrameCallback` 帧时钟驱动字幕切换，移除 250ms 渲染轮询；暂停 / 拖动 / 倍速由媒体事件与低频守护覆盖

## 2.2.1 及更早

- shadow DOM 进度表深度遍历兜底、英/中轨独立偏移、滑动中位数估计器 + 20s 先验、Anti-Drift 绝对/相对时间戳检测等，详见 README 特性说明
