# Disney 双语字幕学习助手 (Disney Bilingual Lens v2)

Disney+ 网页版英语学习插件：英文官方字幕 + 中文（官方优先 / 机器翻译兜底）双语显示，点击英文单词查词，自带诊断面板。

支持 Chrome / Edge（Chromium 内核，Chrome 116+）与 Firefox 132+。

---

## 为什么重做这个插件

原先使用的 [KomorebiWerts/disney-language-lens](https://github.com/KomorebiWerts/disney-language-lens)（v1.1.1）存在两个硬伤，任何一个命中你看到的就是 Disney 原生单语字幕（即"不是双语"）：

| # | 问题 | 说明 |
|---|------|------|
| 1 | **必须同时存在官方英文 + 官方中文两条字幕轨** | 美区 Disney+ 绝大多数内容没有简体中文字幕轨（只有 English / Español / Français），插件直接放弃渲染 |
| 2 | **渲染时钟强依赖播放器 DOM 的两个无障碍元素**（`.text-to-speech-status` 文本与进度条 `aria-valuenow`） | Disney 改版、或这两处暂时取不到时，"整集时钟"永远不就绪，一条字幕都不渲染 |

v2 的对策：

- **官方中文轨道优先，缺失时自动降级为机器翻译**（Google 翻译接口，逐句翻译 + 预取 + 本机缓存），任何地区内容都能出双语
- **时钟直接使用 `video.currentTime`**（与多个成熟开源项目一致），辅以进度条交叉校验 + 原生 TextTrack 文本匹配自愈（自动修正时间轴漂移），不再依赖播放器无障碍 DOM
- **诊断角标**：页面右上角常驻 `DBLens` 徽标（绿/黄/红），点击展开轨道、字幕条数、时钟源、最近错误，一眼定位卡在哪一步
- 支持滑动窗口字幕清单（30s 定期重拉、按 sequence 接力合并），支持 `X-TIMESTAMP-MAP` 时间归一

---

## 安装

### 方式一：下载现成安装包（推荐）

到 [Releases](https://github.com/gongyijie85/disney-bilingual-lens/releases) 下载最新版，按浏览器选择：

**Chrome / Edge / Brave / Opera**（下载 `*-chromium.zip`）：

1. 解压 zip 到一个**长期保留**的目录（不要放在下载夹里直接双击运行）
2. Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`）
3. 打开「**开发人员模式**」，点「**加载已解压的扩展程序**」，选中解压出的文件夹（内含 `manifest.json`）
4. 打开/刷新一部 Disney+ 影片，右上角出现 `DBLens` 徽标即已接管

**Firefox 132+**（下载 `*-firefox.xpi`）：

1. 打开 `about:debugging#/runtime/this-firefox`
2. 点「**临时载入附加组件**」，选中下载的 `.xpi` 文件
3. 打开 `about:addons` → 找到本扩展 → 「**权限**」→ 勾选全部主机权限（Firefox 不会自动授予，不勾选则字幕不显示）
4. 临时载入的扩展在浏览器重启后失效，需重新载入一次（这是 Firefox 对未签名扩展的限制；如需永久安装，后续可提交 Mozilla 商店签名）

**Safari**：暂不支持（Safari 扩展需 macOS + Xcode + Apple 开发者账号打包，Windows 无法生成）。

### 方式二：从源码目录加载

1. 把 `disney-bilingual-lens` 整个文件夹放到一个**长期保留**的目录
2. Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`）
3. 打开右上角/左下角「**开发人员模式**」
4. 点「**加载已解压的扩展程序**」，选中 `disney-bilingual-lens` 文件夹（内含 `manifest.json`）
5. 打开/刷新一部 Disney+ 影片，右上角出现 `DBLens` 徽标即已接管

更新代码后，在扩展管理页点该插件卡片上的「重新加载」↻，再刷新 Disney+ 页面。

## 使用

- 双语字幕自动显示在播放器下方（黄色为中文行），可在弹窗里调字号 / 距底部 / 行序
- **点击英文单词**（或悬停 0.15s）弹出查词卡：单词翻译、当前整句翻译、音标、词性、英文释义、朗读
- **收起取词卡**：点卡片右上角 `×` 或按 `Esc`。观影时可在扩展弹窗关闭“悬停查词（点击英文单词）”，立即收起卡片并停止取词弹出，中英字幕继续显示。
- 弹窗里三种双语模式：
  - **自动**（推荐）：有官方中文轨用官方，没有就用机器翻译
  - **仅官方字幕**：不联网翻译
  - **始终机器翻译**：即使有官方中文也不用

## 看不到双语？按顺序排查

1. **刷新影片页** —— 插件需要在播放器加载清单之前完成注入
2. **看右上角 DBLens 徽标**（或扩展弹窗状态卡）：
   - `找轨道`（黄）→ 还在等播放器加载 m3u8 清单；点开徽标看"最近清单"是否有 URL。若一直为空：确认网址是 `www.disneyplus.com`、播放的是正片而非预告
   - `无英轨`（红）→ 该内容本身没有英文字幕轨
   - `官方双语`（绿）→ 正常
   - `英文字幕`（绿）→ 仅官方模式且没有中文轨，正常显示英文一行
   - `英+翻译`（绿）→ 正常（第二行为机器翻译，首句可能延迟 <1s）
3. **机器翻译不出中文** → 展开诊断查看错误。`google-gtx: Failed to fetch` 表示翻译请求未成功；可打开 [Google 翻译连通性测试](https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&dt=t&tl=zh-CN&q=Hello)（仅发送 Hello）。若出现“异常流量”或人机验证页，需先手动完成验证；网络恢复后回到影片按 `R` 立即重试，已有成功译文缓存会保留。
4. **建议在 Disney 播放器里开启原生英文字幕轨**（作为文本指纹校准的参照；中文等其他语言的轨文本对不上，仅英文有效）。扩展字幕出现时会暂时隐藏原生字幕画面，避免两层字幕重叠；扩展字幕清空或停用后会恢复原生显示。

## 字幕与声音不同步？

**快捷键（播放页直接按）：**

| 键 | 作用 |
|----|------|
| `[` | 字幕提前 0.5s（字幕比声音慢时用） |
| `]` | 字幕延后 0.5s（字幕比声音快时用） |
| `Shift+[` | 字幕提前 10s（大步粗调） |
| `Shift+]` | 字幕延后 10s（大步粗调） |
| `R` | 重新探测失败清单、重载字幕轨道并重新自动对齐 |
| `\` | 归零 |

调整即时生效并持久保存，屏幕会浮现当前偏移值；也可在扩展弹窗"手动同步"滑块里调（-30 ~ +30s）。

首次字幕轨道加载失败会按 2 秒、4 秒退避重试，连续三次失败后冷却 60 秒再尝试；网络恢复后可自动继续，也可按 `R` 立即重试。机器翻译失败保持可重试状态，不会把空白永久缓存；`R` 同时清除翻译退避，切换简繁体也会重新请求新语言，恢复成功后清除对应的旧翻译错误。

**还是对不上时（v2.1.0 对策）**

- 先按一次 `R` 键：一键清空全部对齐状态并重新自动校准（换集后状态残留、窗口切换异常都能修）
- 还是差固定的一两秒 → 多半是 video 时间与进度条时间的恒定差没被吸收：v2.1.0 起用滑动中位数估计器持续吸收（旧版只吸收 >1.5s 的差，0.3~1.5s 的恒定差会永远漏掉）；残余用 `[` / `]` 微调
- 中文行对不上但英文行正常 → v2.1.0 起英/中字幕轨**各自独立对齐**（旧版共用一个偏移，两轨时间基不同时会中文错位）
- 仍不能解决 → 点开 HUD 徽标详情面板，把"版本 / 清单 / 检索 / 偏移 / 对齐"几行的内容发给我，即可精确定位

**关键发现（v2.2.0，基于 marsteel/disney-plus-dual-subtitles 源码与社区 issue 调研）：**

- **Disney 播放器的 `video.currentTime` 比字幕/内容时间轴固定多约 20 秒**（播放器前导缓冲，marsteel 实测 `disneyStableOffset=20`）。本插件已内置 20s 先验：进度条能读到就用中位数校准，读不到（shadow DOM 结构变化/全屏）也先用 -20s 兜底
- **Disney 进度条在自定义元素 shadow DOM 内部**（`disney-web-player-ui` → `progress-bar` → shadowRoot），普通 `querySelector` 找不到。v2.2.0 已按 marsteel 验证路径穿透读取（附 `.slider-container`、light DOM 兜底）——这是此前多版"怎么修都对不上"的直接原因之一：时间校准根本没有输入
- **Anti-Drift 绝对/相对时间戳检测**（v2.2.0）：Disney 部分 VTT 使用绝对时间戳（含已知"7.5 分钟偏移"问题），现按"第一 cue 起点 >10s 且接近分段偏移"判定，绝对型直接采用 cue 时间，不再叠加分段偏移
- Disney 播放器**随机插入制片厂片头（bumper）**会导致播放器时间与字幕时间错位（社区 issue dualsub-support#593 证实，约 3s）——遇到时按 `R` 键重新对齐，或用 `[` / `]` 微调

**从影片中间开始看，字幕整体对不上？（v2.0.3 已处理）**

- 原因：从中间开始播放时，Disney 下发的是**滑动窗口字幕清单**（只覆盖当前位置附近），清单内部时间从 0 计起，与视频全局时间轴整体错位几十分钟
- 对策 —— **三层自动对齐**，按优先级依次尝试：
  1. **MPEGTS 时间戳映射**（首选）：字幕分段里的 `X-TIMESTAMP-MAP` 携带全局时间戳，窗口首段锚点直接给出时间轴差，**不依赖任何播放器设置**，通常 1~2 秒内完成
  2. **原生字幕文本指纹**：用 Disney 播放器原生 TextTrack 的字幕文本做多点交叉验证求出时间轴差 —— 需要在 Disney 播放器里**开启原生英文字幕轨**才有效
  3. **几何估算兜底**：以上都不可用时（约 9 秒后），按"窗口起点 ≈ 加入播放的位置"估算
- 对齐完成前不渲染字幕（徽标显示"对齐中"，避免满屏错位字幕）；HUD 详情面板的"对齐"行会显示最终采用的方式（MPEGTS / 指纹 / 估算）
- 若估算仍有小偏差，用 `Shift+[` / `Shift+]` 每次挪 10 秒粗调，`[` / `]` 精调

**自动校准（v2.0.1~2.2.3 机制）：**

- 主时钟统一为 `video.currentTime + 常数偏移`；进度条与 video 时间的稳态差用**滑动中位数**（12 样本 ≈ 3s + IQR 收敛检查）持续吸收，无幅度门槛（v2.1.0：旧版 >1.5s 门槛会漏掉亚秒级恒定差）；进度条读自 shadow DOM（v2.2.0 修复），并预填 20s 先验加速收敛（Disney video 前导偏移，v2.2.0）
- **进度条读取三层兜底**（v2.2.1）：固定路径（disney-web-player-ui→progress-bar）→ `.slider-container` → **通用 shadow DOM 深度遍历**（2s 缓存 + 50ms 扫描预算，Disney 改版也能找到）
- 英/中字幕轨**各自独立偏移**（v2.1.0），滑动窗口场景 MPEGTS 映射即时对齐 + 文本指纹持续精修
- Anti-Drift 绝对/相对时间戳检测（v2.2.0，修复"7.5 分钟偏移"类误判）
- 每 5 秒做小步漂移自愈校准，连续两次测得一致才应用（防误匹配），disabled 轨道会临时启用读取；漂移超过 30s 视为轴突变立即应用
- HUD 详情面板：版本号、清单信息（MSL/分段数/覆盖范围/MPEGTS 锚点）、实时检索残差（t2 与命中 cue 窗口）

**帧级刷新（v2.2.2）：**

- 字幕在浏览器送出每个视频帧时刷新，直接使用该帧的 `mediaTime`；不再由固定 250ms 计时器决定字幕切换时刻。
- 暂停、拖动、倍速和播放器重建仍由媒体事件与低频守护检查覆盖；不支持该浏览器 API 时自动回退。

**整秒进度条修正（v2.2.3）：**

- Disney 某些播放器把 `aria-valuenow` 截断为整秒，且仅每秒刷新一次；它现在只用于粗定位和跳转检测，不参与亚秒偏移更新。进度条提供小数值时，才参与精细校准。

**拖动后整集时钟重定位（v2.2.4）：**

- Disney 在跨媒体分段跳转后会让 `video.currentTime` 回到分段内时间，而不是整集时间。
- 扩展现在优先读取 Disney 播放器的精确无障碍整集毫秒时钟，每次拖动后立即重建「分段时间 → 整集字幕时间」的偏移。
- 正常播放仍由 `requestVideoFrameCallback` 的媒体帧时钟驱动，避免用低频整秒值渲染导致抖动。

**Disney 页面播放器 API 主时钟（v2.2.5）：**

- 不再把分段相对的 `<video>.currentTime` 作为 Disney 主时钟，改读 `disney-web-player.mediaPlayer.timeline.info.playheadPositionMs` 的整集播放位置。
- MAIN world 在播放器 playhead 变化时通过动画帧通知隔离 world，隔离 world 收到后立即渲染；不再等待不稳定的分段视频帧回调。
- 严格使用 Disney 原始 playhead 样本，不在样本间自行外推；正常播放禁止小幅时钟倒退，真实拖动则立即接受新时间轴。
- 该私有播放器 API 的选择参考了 MIT 许可的 [KoalaSync](https://github.com/Shik3i/KoalaSync) Disney+ 集成；无障碍时钟和进度条仅作为旧版播放器降级路径。

**发布前整备（v2.2.6）：**

- 修复换集后旧字幕轨的 30 秒清单重拉定时器泄漏（旧轨道 URL 被永久重拉）
- HUD 诊断面板对来自网络的轨道名 / 错误信息 / 清单 URL 做 HTML 转义后再拼接
- 查词卡"当前语境"行补传当前英文原句（此前恒为空）
- 删除死代码：background.js 不再加载未使用的 core.js；core.js 移除无调用方的 `splitWords`；版本号统一读 manifest，不再三处硬编码

**端到端验证（本地 Disney 模拟器：复刻 20s 前导 + shadow DOM 进度条 + 滑动窗口清单）**：滑动窗口检测 → MPEGTS 锚定（锚=窗口起点 540s）→ 分轨偏移 → 渲染命中台词，全链路误差 <1s（1Hz 进度条量化极限），双语正常输出。

## 文件结构

```
disney-bilingual-lens/
├── manifest.json          # MV3 清单（Chrome / Edge / Chromium 系）
├── firefox-manifest.json  # Firefox 专用清单（事件页 background + gecko 配置）
├── CONTEXT.md             # 术语表（消歧四个同名 offset 等），不含实现细节
├── docs/adr/              # 架构决策记录 0001–0005（范围冻结、可用性承诺等）
├── build.ps1              # 一键打包脚本 → dist\ 下 chromium.zip / firefox.xpi
├── src/
│   ├── injected.js        # MAIN world：捕获 .m3u8 响应副本与完整签名地址
│   ├── core.js            # HLS master/media playlist + WebVTT 解析（无依赖）
│   ├── content.js         # 隔离 world 编排：轨道加载、时间同步、翻译队列、状态机
│   ├── ui.js              # Shadow DOM：双语字幕、查词卡、诊断角标
│   └── background.js      # 后台：Chrome 为 Service Worker，Firefox 为事件页
├── popup/                 # 设置弹窗（含实时状态）
├── tests/
│   ├── run.js             # 统一入口：node tests/run.js
│   ├── stubs.js           # 浏览器/扩展 API 桩，驱动真实 content.js
│   ├── assert.js          # 断言收集与退出码
│   ├── settings-and-retry.js   # 设置切换生效 + 翻译失败退避
│   ├── segment-backoff.js      # 分段失败退避与标毒
│   └── render-guard.html       # DOM 用例，由 headless Chromium 执行
├── .github/workflows/ci.yml
├── icons/
└── test-core.js           # 解析层自测（node test-core.js，41 项断言）
```

## 自测

解析层单跑（无需浏览器）：

```
node test-core.js
```

完整套件：

```
node tests/run.js
```

`tests/run.js` 会跑解析、字幕发现与生命周期、翻译与查词、设置、缓存、权限和性能回归。网络用例以合成响应驱动真实源码，不请求外部服务；本机 Chromium / Edge 负责字幕渲染和真实弹窗 DOM 检查，覆盖 range 越界截断、整集时钟显示与点词高亮。整条链路零依赖、无构建步骤。

两个辅助开关：

- `DBL_SRC=<目录>` 让行为用例改用指定目录下的源码，用于把同一套断言打到另一个版本上做 A/B 对照
- `DBL_ALLOW_NO_BROWSER=1` 在无浏览器环境下跳过 DOM 用例；**CI 里不要用**，跳过等于没测

新增修复用例先在未修改源码上确认失败，再验证修复后通过。历史 v2.2.7 基线上的 `settings-and-retry` 红 8 条、`segment-backoff` 红 4 条、`render-guard` 红 3 条；当前完整结果以 `node tests/run.js` 输出为准。

退避与节流类断言走的是桩内虚拟时钟（`Date.now` 被接管，用 `advance()` 显式跨越窗口），不依赖真实计时区间，因此在慢速 CI runner 上不会因为"多等了一会儿就跨过 2 秒门槛"而假红。

## 隐私

- 字幕数据直接来自当前 Disney+ 播放页
- 机器翻译仅把当前句子文本发送到 Google 翻译公开接口；查词仅把单词发送到 dictionaryapi.dev
- 不收集、不上传任何浏览记录、账户信息；翻译/查词结果缓存在本机

## 替代开源项目（不想自装也可参考）

- **1jifang/DualSub** —— Netflix/Disney+ 双语，多翻译引擎（DeepL/Google/Microsoft），批量翻译，功能最全
- **marsteel/disney-plus-dual-subtitles** —— MIT 协议，专攻 Disney+ 的滑动窗口与防漂移
- Chrome 商店 **Dualsub**（gnlibmlfpencglodjpgnalbdebfhpmfp）—— 老牌多字幕扩展

## 免责声明

非官方扩展，与 Disney 无隶属关系；需要自备 Disney+ 订阅。仅供个人语言学习使用。

## License and upstream attribution

Original Disney Bilingual Lens code is MIT-licensed; see [LICENSE](LICENSE). The referenced/adapted MIT projects retain their original copyright and permission notices in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), included in both browser installation packages. This repository does not license Disney content or trademarks.
