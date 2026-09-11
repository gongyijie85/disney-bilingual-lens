# 更新日志

## 2.2.8（2026-09-11）

- 修复：弹窗切换「双语模式」或「简/繁」在当前影片内完全不生效（两者只在首次收到字幕清单时被消费）；现于设置变更时用已存轨道重跑选择，并修正「仅官方字幕（无中文轨）」与「始终机器翻译」共享签名导致切换被早退跳过
- 修复：翻译请求失败被永久缓存为空串，一次网络抖动或 MV3 Service Worker 回收即让该句整集不再出中文；改为三态缓存 + 指数退避（2s→4s），三次连败后标毒并写入 lastError（恢复 v1 既有语义，见 docs/adr/0003）
- 修复：语言偏好变化后，旧语言的在途翻译响应会回填成新语言结果（切繁体仍显示简体）；加入请求代号，过期响应在落地前丢弃
- 性能：英文行与中文行按文本比对跳过重渲染。此前每个播放帧无条件重建整行单词节点，实测每秒约 840 个节点
- 修复：点词后高亮在数帧内丢失——高亮承载于被逐帧销毁重建的按钮元素，且鼠标不动时 hover 定时器拿到的是脱离节点；由上一条一并解决
- 文档：新增 CONTEXT.md（术语表，含四个同名 offset 的消歧）与 docs/adr/ 五条决策记录：范围冻结、不承诺可用性、失败不缓存、不做词形还原、时钟不外推
- 验证：node test-core.js 41 项通过；上述修复以「同一套断言分别跑在修复前后代码」对照验证（修复前 7 条失败，修复后 9/9 通过），未连真实 Disney+ 播放页
- 已知未做：字幕分段失败的退避重试（与本条同反模式的分段侧）；本次三项修复未附回归测试

## 2.2.7（2026-09-09）

- 打包：新增一键打包脚本 build.ps1，产出 Chromium 安装包（Chrome / Edge / Brave / Opera）与 Firefox 安装包（.xpi），发布至 GitHub Releases，下载即用
- Firefox 适配：新增 firefox-manifest.json（事件页 background.scripts、gecko 扩展 ID、strict_min_version 132.0——requestVideoFrameCallback 与 world:MAIN 所需版本）；代码零改动复用（Firefox MV3 的 chrome.* 命名空间自 109 起支持 Promise）
- 安装说明：README 新增"下载现成安装包"安装方式，含 Firefox 主机权限手动授予步骤与 Safari 不支持说明
- 修复：build.ps1 在 PowerShell 5.1 下因 UTF-8 无 BOM 中文注释被按 ANSI 解析导致语法损坏的问题（脚本须保存为 UTF-8 with BOM）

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
