# 播放器时钟不外推，以便禁止倒退的规则能用样本原值比较

`core.js` 的 `projectPlayerTime` 刻意不使用 `nowMs` 在样本之间外推，原样返回 Disney 的 playhead 样本位置。原因是 Disney 原生字幕渲染正是在同一批离散 playhead 更新上切换 cue，外推会让叠加层提前跳字——即使外推出的时间在数学上是合理的。

真正需要记下来的是它跟 `reconcilePlayerSample` 的耦合，这一点没有注释、也没有测试覆盖：后者靠 `if (!paused && !discontinuity && position < projected)` 把正常播放中的小幅时钟倒退夹回去，而这条判断成立的前提恰恰是**不外推**——`projected` 因此严格等于上一个样本的位置，`position < projected` 才等价于"新样本真的倒退了"。

如果有人把外推加回 `projectPlayerTime`，`projected` 会随墙钟持续领先于上一个样本，该条件将在正常播放中反复误触发，把时钟一路向前推，表现为字幕**累积性前漂**。运行时不会抛任何错——拦得住它的只有 `test-core.js:123` 那条断言，而它的名字（"without extrapolation"）并没有说明为什么这个不变量非成立不可。

## Consequences

- 外推若直接加在 `projectPlayerTime` 上会被立刻抓到：`test-core.js:123` 用 `receivedAt:5000 / nowMs:5250 / paused:false` 断言返回值恰为 `1000`，外推得到 `1000.25` 即失败。**真正没有防护的是另外两种情形**：不改这个函数、而在别处新增一条外推路径供 `content.js` 直接消费（此时 `:123` 依旧通过，但 `reconcilePlayerSample` 拿到的 `projected` 语义已变）；以及"上述夹取规则依赖本不变量"这层关系本身在代码里无处声明。
- 倍速播放时叠加层只在 Disney 自己的 playhead 采样节奏上更新，不做插值补偿。这是接受的行为，但当前没有实测过 2× 下该节奏是否足够密——若将来观察到倍速下字幕明显迟滞，应先测量再决定是否在此处开口子，而不是直接加外推（那会同时破掉上一条的不变量）。
- `playbackRate` 参数在 `projectPlayerTime` 与 `reconcilePlayerSample` 中均未使用，是这条"只认样本原值"决定的残留接口。删掉它无副作用；留着不构成任何约束。
