# 已知问题

记录已复现但还没修掉的问题，避免同样的坑再踩一遍。

## 会话管理专项审计（已完成）

原先这里的「TODO：会话管理要单独审计」已经做完：逐条结论、证据与修法见
[`session-audit.md`](./session-audit.md)。10 条疑点的结论：

1. 版本号的时间基准 —— 有问题：时钟回拨后在途记录再也写不进去（见下文「时钟回拨后该聊天的在途状态再也写不进去」）。
2. 墓碑与绑定的合并顺序 —— 没问题：墓碑与绑定都按版本比较，不会误删更新的绑定。
3. 交接路径没有打通新机制 —— 有问题：交接不带绑定版本与轮次开始时间（见下文「交接不带走绑定版本与轮次开始时间」）。
4. `/stop` 的打断判定 —— 正常路径没问题，与 `/reset` 的口径不一致（见下文「`/stop` 与 `/reset` 的打断判定口径不一致」）。
5. `/compact` 的判忙 —— 有问题：与「重启后消息卡在队列」同根因。
6. 全局会话搜索 —— 没问题：最坏扫描 9000 条记录、45 次 list 调用；跨目录只按标记匹配。
7. 机器锁易主的时序 —— 有问题：最长 30 秒的窗口（见下文「机器锁易主与写共享状态之间有最长 30 秒的窗口」）。
8. `/stop` 与长回合的交错 —— 状态一致没问题；副作用是 `/stop` 之后模型仍可能发出消息。
9. 队列与状态的一致性 —— 有问题：失败批次重试不检查上游状态（见下文「失败批次重试时不检查上游是否在执行」）。
10. 共享状态文件的格式演进 —— 有问题：降级会丢掉全部绑定（见下文「降级到旧版本会丢掉全部会话绑定」）。

审计另外确认了一个不在清单里的问题，严重度最高：**重启后的第一次投递绕过了「上游仍在执行」判定**
（见下文同名条目）。

这些问题都有仓库内的回归用例，按当前行为断言，`bunx vitest run tests/session-audit.test.ts` 即可复现。

## 重启后消息卡在队列，上游收不到新消息

### 现象

- 插件重启（进程重启、热重载、OpenCode 更新）之后，某个聊天不再回复新消息。
- 日志里能看到「收到 QQ 消息」，但没有「已投递消息到会话」；追踪文件里只有
  `event_received`，没有 `agent_start`。
- 消息一直堆在插件自己的队列里，队列长度持续增长。

### 触发条件

1. 上游会话里有一轮还没结束（模型在跑，或者被中断后上游仍认为 busy）。
2. 插件重启，`restoreInflight()` 恢复出「在途轮次」（`state.current` 非空）。
3. 之后进来的消息入队后，`deliver()` 判定上游仍在执行，消息被扣在本地队列里。

### 根因

阻断点在 `src/session/manager.ts` 的 `deliver()`：

```ts
if (!force && state.sessionID && this.verifiedSessions.has(state.sessionID)) {
  if (await this.sessionRunning(state.sessionID)) {
    // 上游仍在执行，保留在队列
    return
  }
  ...
}
```

`sessionRunning()` → `upstreamRunning(time)`，只看 `time.busy > time.idle`。

按上游 schema 的定义（`@opencode/schema` 的 `Session.time`）：

- `time.busy`：最近一次执行的**开始**时间；执行期间 `time.idle` 还是上一轮的结果。
- `time.idle`：最近一次**完成**的执行的结束时间。
- 「重启后恢复会话会开启一次新的执行」。

于是：重启后上游恢复会话会开一次新的 execution；如果这次执行卡住（模型没跑完、
工具没结束，或者恢复后空转），`time.busy` 就一直停在开始时间、`time.idle` 不更新，
插件永远认为「上游还在跑」，队列里的消息永远投不出去。

第二个问题：重启恢复出来的「在途轮次」让插件以为这一轮还在跑——`activeTurn()` 非空，
发送去重守卫按「这一轮已经回复过」处理，`awaitingSend` 与上游的真实进度也对不上。

### 影响

- 该聊天不再回复新消息；消息只进本地队列。
- 队列有上限（`MAX_BUFFER_TURNS` = 100），超出后新消息直接被丢弃。

### 诊断要点

- info 级日志（已把收发关键节点提到 info，正在发布中）：
  「收到 QQ 消息」「消息已入队（累计 N 条）」「上游仍在执行，保留 N 条消息」
  「已投递消息到会话」。
- 追踪文件：只有 `event_received`、没有 `agent_start`，说明消息没投进上游。
- 上游状态：`ctx.session.get()` 的 `time.busy` / `time.idle` / `time.updated` / `outcome`。
- 在 TUI 里手动 interrupt 那个会话通常能立刻恢复。

### 已评估并被否决的方案

1. **超时即打断**：上游 3 分钟没进展就 `ctx.session.interrupt()`。会直接终止正在运行的
   长工具（合法任务也会被杀掉）。否决。
2. **超时检测 + 工具状态判断**：读 `ctx.session.context()`，看最后一条 assistant 消息里
   有没有 `status` 为 `running` / `streaming` 的工具 part——有就继续等，没有才放弃这一轮。
   不打断，但插件自己维护了第二份状态（进展信号 + 计时器），和上游状态重复。否决。

### 候选方案（单一状态源）

- **A. 不再恢复在途轮次，上游忙时把消息直接投进上游 inbox。** `ctx.session.prompt` 本来
  就只是入队（返回 `SessionInboxUser`），消息进上游 inbox 后由上游自己排队执行；本地只留
  还没投过 prompt 的消息。状态只以上游为准。风险：上游那次执行不结束，inbox 里的消息同样
  不会跑，但状态是干净的，TUI 里能看到。
- **B. 结束信号只认上游事件。** 删掉 `sessionRunning()` 的轮询判定，把
  `session.execution.succeeded` / `session.execution.interrupted` / `experimental.idle`
  作为唯一的轮次结束依据，watchdog 只做兜底。风险：漏掉事件就再也投不出去。
- **C. 用 `session.status` 事件代替时间戳推断。** 上游的 `session.status` 事件直接带
  `status.type`（`idle` / `retry` / `busy`），语义就是「上游此刻有没有在跑」，比
  `time.busy > time.idle` 的时间戳猜测准。状态源仍是上游。风险：`session.status` 是
  ephemeral 事件，重启后不补发，启动时还是得靠 `ctx.session.get()` 的快照兜底，而快照
  本身依旧是时间戳推断。
- **D. 把「在途轮次」和「上游在执行」拆成两件事。** 只有收到 `session.execution.started`
  才认为上游真的开了一轮；`restoreInflight()` 恢复出来的 `state.current` 不再作为「上游
  在跑」的依据，只保留「这一轮已经发过、可能已经回复过」的语义。
  `session.execution.*` 是 durable 事件，重启后仍能补收，可靠性比 ephemeral 的
  `session.status` 高。风险：`started` 只覆盖插件订阅之后发生的执行，重启前那一轮拿不到，
  仍要用 `time.busy` / `outcome` 快照补齐。
- **E. 卡住就换会话，不再等上游。** 复用已有的 `resetTarget()`（`/reset` 命令）和
  `retireSession()`（interrupt + remove + 冷却 10 分钟）；新建会话后用 `prepareTurn()` 的
  历史回补从 QQ 侧重新拉最近若干轮消息（`config.history.count`），把上下文搬到新会话，
  同时清掉 `state.historyDone` 让回补能重跑。状态源：会话绑定本身。风险：换会话会丢掉
  上游那一轮的中间状态，历史回补只覆盖最近若干轮；冷却期内同一聊天要排队。
- **F. 本地队列只负责「还没投过 prompt 的消息」。** A 的落地细则：本地队列的职责边界到
  `ctx.session.prompt` 返回为止，拿到 `SessionInboxUser` 就从本地移除，之后完全以上游
  inbox 为准。风险：插件侧看不到「还剩几条」，只能靠 `session.inbox.*` 事件和 TUI 观察；
  上游那一轮不结束，inbox 里的消息同样不跑。

### 相关代码位置

- `src/session/manager.ts`：`restoreInflight()`、`deliver()`、`sessionRunning()`、
  `upstreamRunning()`。
- `src/index.ts`：上游事件订阅、`scheduleMessage`、`handleMessage`。

## 日记生成会话长期复用，上下文只增不减

### 现象

- 每天的自动生成都复用同一个上游会话，提示词叠在旧上下文上。
- 运行足够久之后，生成请求会因超出模型上下文而持续失败。

### 现状

- 会话 ID 存在 `ctx.storage` 的 `diary-summary-session`，重启后继续复用（`src/diary/summary.ts`）。
- 目前只有单次生成的 120 秒超时，没有轮次上限，也没有按天重建。
- 2026-11-11 的审计把它列为低危，未要求本轮修复。

### 候选方案

- **A. 按天换生成会话。** 把 `ctx.storage` 的键从 `diary-summary-session` 换成带日期的键
  （如 `diary-summary-session:2026-11-11`），每天第一次生成时新建会话，昨天的会话用
  `ctx.session.remove()` 清掉。状态源：上游会话本身 + storage 里记的当前会话 ID。
  风险：每天多一个会话需要清理；跨天不再共享上下文。
- **B. 每轮结束后压缩历史。** 用 `ctx.session.compact({ sessionID })`（上游自带 compaction，
  `SessionDomain` 有 `compact`）把旧轮次压掉，保留同一个会话。状态源：上游的 compaction
  结果。风险：compact 自己要跑一次模型，多一次开销和失败点；`session.compaction.*` 事件
  要单独处理。
- **C. 给素材总量加字节上限。** 超过上限就截断或分批，避免单次提示词本身过大。
  状态源：输入素材本身。风险：截断会让生成漏掉后面的内容。
- **D. 素材分片 + 多次生成再合并。** 把一天素材按字节切成 N 片，每片单独生成，再把 N 个
  摘要合并成一篇。状态源：输入素材（分片是纯函数）。风险：模型调用次数和延迟成倍上升；
  合并那一步仍可能超上下文，还要再兜一层上限。
- **E. 改用无状态生成。** 用 `ctx.experimental.generate.text({ prompt, model })` 做生成：
  它没有会话、没有历史、没有工具，天然不累积上下文；同时也不需要「给生成会话摘工具」
  （`isSummarySession()`）和「从 session 事件里捞文本」（`buffers` / `waiters`）。
  状态源：返回值 `{ text }`。风险：没有会话就没有 `session.execution.*` 事件可订阅，超时
  只能靠请求取消；这次生成在 TUI 里看不到；输出格式要求要写进提示词。
- **F. 轮次上限兜底。** 同一个生成会话累计 N 轮后强制换新（即使还没跨天），防止同一天内
  多轮生成也把上下文撑爆。状态源：上游会话的轮次计数。风险：N 不好定，估大了照样超。

### 相关代码位置

- `src/diary/summary.ts`：`ensureSession()`、`resolveSession()`、`runOnce()`、
  `DIARY_SUMMARY_SESSION_KEY`。
- `src/diary/collector.ts`：素材收集与保留天数。

## 日记生成超时只放弃等待，不取消上游请求

### 现象

- `summarize()` 超时后当作失败，但请求还在上游跑。
- 迟到的 `session.text.ended` 可能被下一轮尝试消费，最坏情况一个聊天占住调度器约 250 秒。

### 现状

- 超时逻辑在 `src/diary/summary.ts`，只 resolve `undefined`，没有调用 `ctx.session.interrupt()`。
- 调度器仍用一把全局互斥串行处理，实例交接时旧实例的在途写入可能与新实例竞争。
- 2026-11-11 的审计把它列为低危，未要求本轮修复。

### 候选方案

- **A. 超时后真正取消上游请求。** `awaitText()` 超时 resolve 之后调
  `ctx.session.interrupt({ sessionID })`，让上游那次执行停下来；上游随后会发
  `session.execution.interrupted`（`reason` 取值见上游枚举 `user` / `shutdown` /
  `superseded` / `inactivity`，主动打断对应哪一个要实测确认）。
  状态源：上游的 interrupt 结果。风险：interrupt 打断的是整个会话的当前执行，如果生成
  会话和别的逻辑共用就会误伤；要确认 interrupt 之后上游不会再吐 `session.text.ended`。
- **B. 每次生成用独立会话 + 独立 buffer key。** 不再复用一个生成会话，每次尝试（或每个
  `chat#date`）一个会话，`buffers` / `waiters` 的 key 带上这次尝试的标识，迟到的
  `session.text.ended` 落到别的 key 上，不会被下一轮误消费。状态源：每次尝试自己的 key。
  风险：会话数量增加；失去跨轮上下文（和上一节的方案 A / F 是一致的方向）。
- **C. 按 assistantMessageID 认领文本。** `session.text.started` / `session.text.ended` 都带
  `assistantMessageID`，先记下本次尝试对应的 assistant 消息 ID，之后只认这个 ID 的结束
  事件，其余一律丢弃。状态源：上游事件里的消息 ID。风险：开始事件和 prompt 返回之间有
  竞态，认领逻辑要处理「先收到结束事件再拿到 ID」。
- **D. 调度互斥从全局锁改成按 `chat#date` 粒度。** 现在一把 `Mutex` 串行所有聊天，一个
  聊天卡住就堵住别人；改成按 `chat#date` 加锁，不同聊天可以并行。状态源：各自的上游执行
  状态。风险：并发送盘要保证同一目录下的写入不互相覆盖。
- **E. 实例交接时移交在途生成状态。** 复用 `exportHandover()` / `adoptHandover()` 的做法，
  把在途生成的 sessionID 和 buffer 一起移交，旧实例退出后不再处理这些事件。
  状态源：交接数据。风险：交接协议要加字段；旧实例已经 resolve、但上游仍在跑的那部分
  仍要单独处理。

### 相关代码位置

- `src/diary/summary.ts`：`awaitText()`、`runOnce()`、`runSummary()`、`mutex`、`buffers`、
  `waiters`。
- `src/diary/scheduler.ts`：定时 tick 与推送。
- `src/session/manager.ts`：`exportHandover()`、`adoptHandover()`。
- `src/index.ts`：`lease.handover(...)` 的实例交接点。

## 依赖漏洞扫描被 picomatch 的上游公告卡住

### 现象

- CI 的「依赖漏洞扫描」步骤失败，报 `picomatch@4.0.7` 高危：
  `picomatch vulnerable to ReDoS through single-branch repeated extglobs`
  （`GHSA-fc5q-39xc-vjpf` / `CVE-2026-112366`）。
- 这条公告 2026-11-17 才被 GitHub Advisory Database 复核并更新，所以 2026-11-16 之前的
  CI 还是绿的——与仓库代码改动无关。

### 现状

- 公告写的受影响范围是 `<= 4.0.7`，「修复版本」一栏是 **None**：npm 上 picomatch 的
  最新版本就是 4.0.7，没有可升级的目标版本。
- 依赖路径只有 `vite` / `tinyglobby` → `fdir` → `picomatch`，挂在
  `@opencode/plugin`、`vitest`、`@sveltejs/vite-plugin-svelte` 等包下面。
- 触发 ReDoS 要让攻击者控制传给 picomatch 的 **glob 模式**。本仓库传进去的模式都是
  自己写死的构建期配置，没有外部输入路径，实际风险低。

### 处置

- 扫描步骤加了 `--ignore=GHSA-fc5q-39xc-vjpf`，只豁免这一条，其余高危仍然拦截。
- 豁免是临时的，不是把门禁关掉。

### 移除条件

- picomatch 发布修复版（≥ 4.0.8）后升到该版本并去掉 `--ignore`；
  或上游撤下这条公告。两者任一成立就该把豁免拿掉。

## 重启后的第一次投递绕过了「上游仍在执行」判定

### 现象

- 插件重启后，上游那一轮还在跑，插件却又往同一个上游会话投了一轮。
- 群里只看到一条回复，另一条被静默丢掉；模型日志里能看到两次投递。

### 触发条件

1. 插件重启时上游会话里有一轮还没结束（`restoreInflight()` 恢复出了在途轮次）。
2. 重启后这个聊天收到新消息，进入 `deliver()`。

### 根因

`deliver()` 的忙判定要求会话先在 `verifiedSessions` 里：

```ts
if (!force && state.sessionID && this.verifiedSessions.has(state.sessionID)) {
```

`verifiedSessions` 是「本实例确认过这个会话存在」的缓存，只有 `sessionExists()`、`resolveSession()`、
`recoverSession()` 会往里加（`src/session/manager.ts:2233`、`:2055`、`:2110`）。而 `readBindings()`
恢复绑定时不登记（`:587`），于是恢复出来的绑定第一次进入 `deliver()` 时，忙判定整段被跳过：

- `dispatch()` 直接覆盖 `state.current`（`:1736`），恢复出来的轮次的 `awaitingSend`、角色、
  `replyAllowed` 全部丢失；
- 恢复出来的那轮随后调用 `qq_send_message` 时，发送守卫按「新轮次没发过」放行；它发完之后
  `awaitingSend` 变成 false，新轮次的真实回复就被守卫拒掉（`src/tools/send-guard.ts:48`）。

根因是「上游是否在执行」的判定放错了位置：它属于唯一投递入口 `dispatch()`，却写在 `deliver()`
的新消息分支里，还依赖了与「会话是否存在」耦合的缓存。

### 影响

- 同一个上游会话上并行跑两轮，插件只认后一轮：先发的那条能发出去，后发的那条被守卫拒掉。
- 恢复出来的轮次角色可能丢失，这一轮里 owner / 管理员的权限退化成普通成员。

### 诊断要点

- 日志里同一个 `sessionID` 出现两次「已投递消息到会话」。
- 追踪文件里同一会话有两条 `agent_start`，但只有一条 `response_sent`。
- 新消息投递后 `manager.activeTurn(sessionID)` 返回的是新轮次：恢复轮的 `role` / `traceId` 已经不在了。

### 候选方案

- **A. 忙判定移进 `dispatch()`。** 在唯一投递入口统一判断「上游是否在执行」，忙就不投，
  消息留在队列里。状态源：上游的 `session.status` / `session.execution.*`。
- **B. 恢复绑定时登记会话。** `readBindings()` 恢复后校验会话存在并加进 `verifiedSessions`，
  让现有判定立刻生效。改动最小，但忙判定仍然只覆盖新消息分支。
- **C. 恢复在途轮次时把它标成占用中。** 新一轮要等恢复出来的那轮结束（收到结束事件）才投。

### 相关代码位置

- `src/session/manager.ts`：`deliver()`、`dispatch()`、`readBindings()`、`verifiedSessions`。
- `src/tools/send-guard.ts`：发送去重守卫。

## 失败批次重试时不检查上游是否在执行

### 现象

- 群里偶尔出现两条内容相近、互相重复的回复。
- 上游会话里同时跑着两轮。

### 触发条件

1. 某一轮投递失败（例如客户端超时，但上游其实已经收到了这一轮），批次被冻结在 `state.pending`。
2. 这时上游正在执行。
3. 有新消息到来，`deliver()` 先重试冻结的批次。

### 根因

`deliver()` 里冻结批次的重试排在忙判定之前：

- 重试：`src/session/manager.ts:1641`
- 忙判定：`src/session/manager.ts:1674`

重试走的是 `dispatch()`，而 `dispatch()` 本身不检查上游是否在执行：它直接覆盖 `state.current`
（`:1736`），再往上游投一轮。

### 影响

- 上游同时跑两轮，插件只认后一轮：先发的那条能发出去，后发的那条被守卫拒掉。
- 重试到 3 次仍失败时，这批消息会被丢弃，并给聊天补一条失败提示（`:1650`）。

### 诊断要点

- 日志里「第 N 次投递失败，仍会保留这批消息」之后紧接着又出现「已投递消息到会话」。
- 上游会话里两条 assistant 消息时间挨得很近。

### 候选方案

- **A. 重试前先判忙。** 冻结批次重试前走与新消息相同的忙判定，上游还在跑就继续等。
- **B. 忙判定收进 `dispatch()`。** 唯一投递入口统一判断，冻结批次与新批次共用同一条判定。
- **C. 冻结批次改投上游 inbox。** 不在本地重试冻结的批次，把内容作为新消息投进上游 inbox，
  由上游自己排队（与「重启后消息卡在队列」的方案 A / F 同一方向）。

### 相关代码位置

- `src/session/manager.ts`：`deliver()`、`dispatch()`、`state.pending`。

## 时钟回拨后该聊天的在途状态再也写不进去

### 现象

- 系统时间被回拨过之后，某个聊天重启后恢复不出在途轮次，或恢复出来的是很旧的一轮。
- 该聊天的「在途轮次」记录在共享状态里不再更新。

### 触发条件

1. 系统时钟回拨（NTP 回跳、运维改时间、虚拟机快照恢复），回拨幅度大于两次投递的间隔。
2. 之后再投递一轮：新一轮的版本比存储里的旧版本小。

### 根因

在途记录的版本来自裸的墙上时钟：

- `dispatch()`：`state.turnStartedAt = Date.now()`（`src/session/manager.ts:1754`）
- `writeInflight()` 拿 `turnStartedAt` 当版本（`:921`）
- `endTurn()` 的墓碑版本同样来自它（`:1348`）

`mergeTable()` 只在「本地版本 > 存量版本」时覆盖（`:777`），墓碑也只在「存量版本 ≤ 墓碑版本」时删除
（`:783`）。时钟回拨后新版本一直比存量小：

- 新一轮的在途记录写不进去，存储里那条旧记录成为永久上界；
- 这一轮结束时写的墓碑版本同样偏小，也删不掉那条旧记录。

绑定表不受影响：`bindSession()` 用 `Math.max(Date.now(), previous + 1)`（`:2311`），
`readBindings()` 用存储里的版本恢复基线（`:589`）。

### 影响

- 该聊天的在途状态被冻结在旧值上，直到系统时钟追上旧版本为止。
- 这期间重启，`restoreInflight()` 恢复的是旧记录：角色、`awaitingSend`、`reminders` 都是旧的，
  工具权限也跟着错。

### 诊断要点

- 共享状态里 `inflight` 条目的 `turnStartedAt` 明显早于当前时间，且不再变化。
- `timedatectl` 能看到时钟被调整过。

### 候选方案

- **A. 在途记录也用单调版本。** 加一个 `inflightAt: Map<string, number>` 基线（照 `bindingAt` 的写法），
  写入时取 `Math.max(Date.now(), 基线 + 1)`，读回时用存储里的版本更新基线；墓碑版本用同一个值。
- **B. 版本换成不依赖墙上时钟的量。** 例如「轮次序号 + 实例标识」，跨实例比较要另立规则。
- **C. 检测到时钟回拨就拒写。** `Date.now()` 比上一次写入小时，不写该目标的状态并告警，
  避免静默写入旧值。

### 相关代码位置

- `src/session/manager.ts`：`dispatch()`、`writeInflight()`、`endTurn()`、`mergeTable()`。

## 降级到旧版本会丢掉全部会话绑定

### 现象

- 插件降级到旧版本后，所有聊天都新建了会话，历史全留在旧会话里成了孤儿。
- 旧版本回写共享状态时，会把新版本写的绑定整表覆盖掉。

### 触发条件

1. 新版本已经把绑定写成 `{ sessionID, at }` 对象格式（`src/session/manager.ts:794`）。
2. 回退到 `27a46fc` 之前的版本。

### 根因

- 旧版（`27a46fc^`）读绑定只认字符串：`git show 27a46fc^:src/session/manager.ts` 第 443 行
  `typeof value !== "string"` 就跳过；写回时整表覆盖成 `Record<string, string>`（同文件第 515-519 行）。
- 新版写的是对象（`src/session/manager.ts:794`），旧版读不了 → 所有绑定被跳过 → 每个聊天都新建会话。
- 反方向没问题：新版读旧格式由 `parseBindings()` 兼容（`:140`），旧格式版本记 0。

### 影响

- 每个聊天都新建会话，上下文从头开始；旧会话成为机器人再也看不见的孤儿。
- 旧版回写时把新格式整表覆盖成字符串，版本信息与墓碑语义一起丢失。

### 诊断要点

- 降级后日志里大量「已投递消息到会话」但会话 ID 都是新的。
- 共享状态里 `bindings` 的值从对象变成字符串。

### 候选方案

- **A. 新版同时维护一份旧格式。** 旧格式写在另一个键（如 `bindings.legacy`），读时优先新键、
  回退旧键；降级后旧版本仍能从 `bindings` 读到绑定。
- **B. 换新键名。** 新版改用 `bindings.v2`，旧键保留一个版本周期。降级后旧版本读旧键仍可用，
  但升级回来会丢掉旧版本期间的改动。
- **C. 明确不支持降级。** 发布说明里写明「降级前先 `/reset` 全部会话」，并把绑定表做成可导出。

### 相关代码位置

- `src/session/manager.ts`：`parseBindings()`、`writeBindings()`。

## 机器锁易主与写共享状态之间有最长 30 秒的窗口

### 现象

- 两个实例短暂并存时，旧实例写出的共享状态可能盖掉新实例的状态。
- 少见，只在机器被挂起或事件循环长时间阻塞后出现。

### 触发条件

1. 持锁实例的心跳停了超过 `STALE_MS` = 120 秒（进程被挂起、机器休眠、事件循环长时间阻塞）。
2. 新实例抢到锁并开始写共享状态。
3. 旧实例在这 30 秒内落盘。

### 根因

机器锁的心跳间隔 `UPDATE_MS` = 30 秒（`src/bot-lock.ts:25`），锁被判失效后由 proper-lockfile 在下一次
心跳才回调 `onCompromised`（`src/bot-lock.ts:60` → `src/index.ts:354`）。回调之前旧实例仍然认为持锁 →
`canWrite()` 为真 → 仍会写共享状态。

写路径本身还有第二道防线：要拿跨进程写锁（`src/state-lock.ts`），拿到锁之后再查一次 `writable()`
（`src/session/manager.ts:672`）。真正冲掉新状态还要版本比较让旧值胜出（要时钟也偏快）。

### 影响

- 旧实例写回的绑定 / 在途记录可能盖掉新实例写的版本（取决于两边的时钟）。
- 严重时表现为「消息投到旧会话」。

### 诊断要点

- 日志里「机器人连接锁失效，停止接收 QQ 消息」与旧实例的落盘时间差。
- `proper-lockfile` 的 `onCompromised` 报错。

### 候选方案

- **A. 缩短心跳间隔。** `UPDATE_MS` 从 30 秒降到 10 秒，窗口同比缩短；代价是心跳更频繁。
- **B. `canWrite` 主动校验。** 每次写之前确认锁目录的修改时间还在心跳窗口内，不依赖回调。
- **C. 共享状态里记持锁者。** 写入时带上持锁者标识，发现持锁者不是自己就放弃写。

### 相关代码位置

- `src/bot-lock.ts`、`src/index.ts`（`canWrite` 闭包、`onCompromised`）。
- `src/session/manager.ts`：`persist()`、`writable()`。
- `src/state-lock.ts`。

## 交接不带走绑定版本与轮次开始时间

### 现象

- 实例交接后紧接着又重启一次，恢复出来的在途轮次是旧实例写的那一条。

### 触发条件

1. 旧实例卸载时把在途状态交接给新实例（`exportHandover()` / `adoptHandover()`）。
2. 交接数据里没有 `turnStartedAt`，新实例写出的在途记录版本偏小。
3. 新实例再重启一次。

### 根因

`exportHandover()`（`src/session/manager.ts:1033`）导出 `current` / `awaitingSend` / `reminders` /
`lastDispatchAt` / `idleAt` / `buffer` / `pending` / `pendingAttempts` / `collectUntil`，
不带绑定版本、墓碑、`turnStartedAt`、`historyDone`、`sessionCreated`。

- 绑定：接手方走 `bindSession()`，按当前时间写新版本（`:2311`），比旧实例新 → 旧实例滞后落盘不会覆盖，安全。
- 在途记录：版本退回 `lastDispatchAt`（`:921`），可能小于旧实例写的 `turnStartedAt` → 合并写时旧记录胜出
  → 接手方的在途状态写不进去。

### 影响

- 交接后在途记录被冻结在旧实例写的那一条上，直到时钟追上去。
- `historyDone` / `sessionCreated` 没带过去，接手后第一次会重新补一次历史（由 `restoredPositions` 缓解）。

### 诊断要点

- 共享状态里 `inflight` 条目的 `turnStartedAt` 是旧实例写的值，交接后不再更新。

### 候选方案

- **A. 交接数据带上 `turnStartedAt`。** 接手方用它作为该目标在途版本的基线。
- **B. 交接整条在途记录。** 把在途记录连同版本一起交接，接手方按存储值的语义写入。

### 相关代码位置

- `src/session/manager.ts`：`exportHandover()`、`adoptHandover()`、`writeInflight()`。
- `src/index.ts`：交接点（`CleanupOrder.handover`）。

## `/stop` 与 `/reset` 的打断判定口径不一致

### 现象

- `/stop` 说「已停止」，但上游那一轮其实还在跑，模型随后又发了消息。
- `/reset` 报「已打断」，即使上游当时根本没有可打断的执行。

### 触发条件

- `/stop` 走 `stopTarget()`，`/reset` 走 `resetTarget()` → `detachSession()`。

### 根因

- 上游返回类型是 `SessionInterruptResponse = { interrupted: boolean }`，`interrupted` 必填布尔
  （`node_modules/@opencode/client/dist/promise/generated/types.d.ts:165`）。
- `stopTarget()` 用 `result?.interrupted !== false`（`src/session/manager.ts:1194`）：把 `undefined`
  当成「已打断」。
- `detachSession()` 根本不读返回值，只要不抛异常就算「已打断」（`:1265`）。

同一件事两套口径：一边把「没有结论」当成功，一边把「抛异常」当失败。

### 影响

- 判定为「已打断」时会给聊天补一句「已停止」，但上游那轮可能还在跑，消息随后又发出来。
- `/reset` 报「已打断」时不准确，但对 `/reset` 的语义（删会话重建）影响不大。

### 诊断要点

- 上游会话里没有 `session.execution.interrupted` 事件，插件却已经提示「已停止」。

### 候选方案

- **A. 两处统一成 `=== true`。** 异常按未打断处理，只在明确返回 `interrupted: true` 时才提示。
- **B. 以事件为准。** 打断后等 `session.execution.interrupted` 事件到了再提示，接口返回值只做参考。

### 相关代码位置

- `src/session/manager.ts`：`stopTarget()`、`detachSession()`。
