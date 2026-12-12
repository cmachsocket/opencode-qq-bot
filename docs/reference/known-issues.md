# 已知问题

记录已复现但还没修掉的问题，避免同样的坑再踩一遍。

## 会话管理专项审计（已修复）

原先这里的「TODO：会话管理要单独审计」已经做完：逐条结论、证据与修法见
[`session-audit.md`](../reviews/session-audit.md)。10 条疑点的结论与处理：

1. 版本号的时间基准 —— 已修：在途记录改用单调版本（`inflightAt` 基线），时钟回拨也写得进去。
2. 墓碑与绑定的合并顺序 —— 没问题：墓碑与绑定都按版本比较，不会误删更新的绑定。
3. 交接路径没有打通新机制 —— 已修：交接数据带上 `turnStartedAt` 与 `historyDone`，接手方据此抬高在途版本基线。
4. `/stop` 的打断判定 —— 已修：`stopTarget()` 与 `detachSession()` 统一成 `result?.interrupted === true`。
5. `/compact` 的判忙 —— 已修：判忙只认上游状态，插件本地的轮次状态不再参与。
6. 全局会话搜索 —— 没问题：最坏扫描 9000 条记录、45 次 list 调用；跨目录只按标记匹配。
7. 机器锁易主的时序 —— 已修：持锁者标识文件让旧实例在写共享状态之前就发现易主。
8. `/stop` 与长回合的交错 —— 已修：会话带「已停止」标记，上游那一轮还在跑时模型再发消息
   会被发送守卫拒掉，上游空闲后自动恢复。
9. 队列与状态的一致性 —— 已修：忙判定收进唯一投递入口，冻结批次重试与新批次走同一条判定；轮次结束时统一清掉 `awaitingSend`。
10. 共享状态文件的格式演进 —— 按「明确不支持降级」处理：降级前先 `/reset` 相关聊天（见下文同名条目）。

审计另外确认的、严重度最高的问题：**重启后的第一次投递绕过了「上游仍在执行」判定** —— 已修：
忙判定移到投递入口，且不再依赖 `verifiedSessions` 这个「会话是否存在」的缓存，恢复出来的绑定第一次投递也会走同一条判定。

回归用例在 `tests/session-audit.test.ts`，现在按修复后的行为断言：`bunx vitest run tests/session-audit.test.ts`。

## 状态面板与机器级锁在多实例下互相打架（已修复）

### 现象

同一个 opencode 进程加载多个 location 时，日志里交替出现两条报错：

- `启动状态面板失败 Failed to start server. Is port 7391 in use?`
- `机器人连接锁失效，停止接收 QQ 消息 Unable to update lock within the stale threshold`

更隐蔽的表现是：面板还能访问，但展示的是**已经不持有机器锁**的旧实例；真正在收消息的那个实例没有面板。

### 根因

- 面板是「每个 location 实例一个」，端口却是全局唯一的：实例之间抢同一个 7391。
- 机器锁的过期阈值（120 秒）小于宿主进程的冻结时长（线上实测 100–230 秒）：心跳停摆后，
  另一个实例按过期锁回收接管，原持有者的心跳发现锁目录变了就判定失锁。
- 失锁的处置只清了 `botLock`，**没有停面板**，于是端口继续被无锁实例占着。

### 处理

- 面板改成**进程级单例**（`src/panel/owner.ts`），只由持锁的实例对外服务；失锁即让出端口。
- 心跳异常先复核归属：令牌文件还是自己的就按误报处理，交还锁后重新认领（`src/runtime/lock-guard.ts`）。
- 过期阈值放宽到 300 秒、心跳仍是 30 秒（`src/file-lock.ts`），容得下一次宿主冻结。
- 面板起不来时状态显式化（`starting` / `ready` / `unavailable` / `disabled`），不再是一台服务着过期数据的孤儿服务。

分析与证据见 [`multi-location-lock-panel.md`](../reviews/multi-location-lock-panel.md)。

### 相关代码位置

- `src/file-lock.ts`、`src/panel/owner.ts`、`src/panel/server.ts`、`src/runtime/lock-guard.ts`、`src/index.ts`
- 回归用例：`tests/file-lock.test.ts`、`tests/panel-owner.test.ts`、`tests/lock-guard.test.ts`、`tests/runtime-handover.test.ts`

### 残留

租约心跳仍在宿主事件循环上：宿主进程长时间冻结时依旧会误判，只是现在的容忍窗口足够长。

## 整机一把锁让不同聊天不能同时发消息（已重构）

### 现象

多个 opencode 实例（线上是「一个聊天一个实例」）跑在同一台机器上时，只有拿到整机锁的那个实例能收发消息；
其它实例调用 `qq_send_message` 直接返回「本实例没有机器人连接锁（这台机器上已有另一个实例在运行），消息未发送」。
两个群同时有人 @ 机器人时，只有其中一个能回。

### 根因

整机锁承担了两件事：① 保证同机只有一条 NapCat 连接、只有一个实例消费消息；② 作为「谁能发消息」的闸门。
线上部署是「一个聊天一个实例」，②把不同聊天串行化了——锁成了跨聊天互斥，而不是跨实例互斥。

### 处理

- 锁粒度降到「每个聊天一把」：锁文件放在 `<数据目录>/state/chats/<kind>-<id>.lock`
  （`src/file-lock.ts`、`src/runtime/chat-ownership.ts`）。
- 整机锁退化成**服务锁**，只决定谁对外服务 7391 面板。
- 归属规则：专用实例（location 即聊天工作区）启动即认领自己的聊天；通用实例只兜底无人持有的聊天，
  遇到接管意图主动让路；先到先得，不互相抢。
- 消息按归属过滤后才进模型；发送与共享状态写入都按归属判定（`src/tools/qq/`、`src/session/manager/`）。
- 每个实例保持自己的 NapCat 连接：同机允许多条连接。

设计与取舍见 [`per-chat-ownership-plan.md`](../reviews/per-chat-ownership-plan.md)。

### 相关代码位置

- `src/file-lock.ts`、`src/runtime/chat-ownership.ts`、`src/index.ts`、`src/tools/qq/`、
  `src/diary/scheduler.ts`、`src/session/manager/`
- 回归用例：`tests/chat-ownership.test.ts`、`tests/file-lock.test.ts`、`tests/runtime-handover.test.ts`

### 残留

- N 个实例 = N 条反向 WS，同一条 QQ 消息会进来 N 次（过滤发生在模型之前，成本低）。
- 属主崩溃后聊天锁要 300 秒才过期被接管，这期间该聊天无人应答。
- 交接状态按聊天分键（`handover:<kind>:<id>`），取走只影响被接手的聊天；旧宿主没有 `scan` 时退回单键，读-改-写与取走都放进共享状态的跨进程写锁，不会互相覆盖。

## 另一个 opencode 进程里的会话看不到 qq_* 工具（已修：`b0c4ed9`）

### 现象

- 同一个 QQ 会话里，模型说「qq_send_message 现在不在我的工具列表里」，随后改用别的工具去找。
- 插件日志里没有对应那次「已注册 QQ 工具」。

### 根因（修复前）

- 旧实现里整机只有一把锁：抢到锁的进程注册工具、持有 NapCat 连接，另一个进程只打一条告警。
  没拿到锁的进程没有运行时，也就没有可用的 qq_* 工具。

### 修复

- `b0c4ed9` 把整机锁细化成「每个聊天一把锁」：每个实例各自注册工具、各自连 NapCat（每个实例一条
  反向 WS），消息按聊天归属过滤，同一条 QQ 消息只有一个实例处理。
- 另一个进程里的会话现在同样能看到并使用 qq_* 工具；能不能发由 `canSend` 按聊天归属判定。
- 相关代码：`src/runtime/chat-ownership.ts`（聊天归属）、`src/runtime/local.ts`（按 location 注册工具）、
  `src/file-lock.ts`（文件锁；面板服务锁只决定谁对外服务状态面板）。

### 状态面板

- 面板整机只有一份：谁拿到面板服务锁谁对外服务 7391，与消息消费无关。

### 交接延迟

- 同一进程内：锁释放后会立刻通知其它实例去抢，接管几乎无延迟。
- 跨进程：收不到通知，等不到锁的那一方仍按 30 秒一轮的周期重试。
- 交接在途状态跨进程可用（见下）；NapCat 连接不再交接——每个实例自己连。

### 跨进程交接在途状态（已实现）

- 在途轮次与攒着的消息不只走进程内的内存通道：属主让出或卸载时把状态按聊天分键写进共享存储
  （`handover:<kind>:<id>`），下一个拿到该聊天的实例（不论在哪个进程）取走并接手。
- 记录取走即删，只影响被接手的那条键；超过 5 分钟的记录按过期丢弃。
- 只有持有该聊天的实例写这条记录：交出去的聊天不写，没有属主时补写也绝不覆盖已有记录，
  否则会把接管者刚建的状态盖掉。接手方认领不到的聊天的状态会原样写回，留给真正的属主。
- 旧宿主没有 `storage.scan` 时退回单个 `handover` 键，读-改-写与取走都放进共享状态的
  跨进程写锁（`state.lock`），多个属主并发写不会互相覆盖；
  新宿主启动时也会读一次旧键，升级前留下的记录照样接得住。
- 交接时上游已经空闲的那一轮分两种：模型发过话就算跑完，直接丢；一句话都没发过
  就留着，接手方在原会话里补一条续跑指令（见 `docs/guide/configuration.md` 的「意外中断与续跑」），
  不能当成已经完成。攒着的消息仍然交给接手方。
- 用例见 `tests/handover-storage.test.ts`、`tests/runtime-handover.test.ts` 与 `tests/session-resume.test.ts`。

### 交接瞬间的消息会丢

- 每个实例都有自己的一条 NapCat 连接，同一条消息会进来多次；换手时旧属主已经交出聊天、
  新属主还没认领，这期间的消息**没有消费者，会直接丢**：OneBot 的事件帧不是队列，
  不会留在 NapCat 侧等下一次订阅。
- 窗口很短（毫秒到秒级），但它确实存在。

### 相关代码位置

- `src/runtime/chat-ownership.ts`：聊天归属锁、接管意图文件。
- `src/file-lock.ts`：文件锁与面板服务锁。
- `src/session/manager/`：在途状态的导出、写入与接手。
- `src/runtime/claim.ts`：面板服务锁的接管重试定时器，`wake()` 供锁释放通知触发。
- `src/instance.ts`：`registerInstance()`/`hasOtherInstance()`（进程内实例登记）、
  `onLockReleased()`（锁释放通知）。

## 上游执行卡住时消息会卡在队列，上游收不到新消息

### 现象

- 某个聊天不再回复新消息；日志里能看到「收到 QQ 消息」，但没有「已投递消息到会话」。
- 消息一直堆在插件自己的队列里，队列长度持续增长。
- 插件重启、手动 `/stop` 或 `/reset` 之后通常能恢复。

### 触发条件

1. 上游会话里有一轮还没结束（模型在跑，或者被中断后上游仍认为 busy）。
2. 这一轮**真的卡住了**：模型没跑完、工具没结束，或者恢复后空转，上游的时间戳不再推进。
3. 之后进来的消息入队后，插件判定上游仍在执行，消息被扣在本地队列里。

### 根因

忙判定在 `src/session/manager/turns.ts` 的 `upstreamBusy()`：`sessionRunning()` → `upstreamRunning(time)`，
只看 `time.busy > time.idle`。按上游 schema 的定义（`@opencode/schema` 的 `Session.time`）：

- `time.busy`：最近一次执行的**开始**时间；执行期间 `time.idle` 还是上一轮的结果。
- `time.idle`：最近一次**完成**的执行的结束时间。

上游卡住时 `time.busy` 停在开始时间、`time.idle` 不更新，插件就永远认为「上游还在跑」。

这条判定现在是唯一投递入口（`deliver()` 开头）的闸门，冻结批次重试与新批次共用它：
上游在跑时两类消息都留在队列里，冻结批次也不计失败次数（不重试、不丢弃）。

### 影响

- 该聊天不再回复新消息；消息只进本地队列。
- 队列有上限（`MAX_BUFFER_TURNS` = 100），超出后新消息直接被丢弃。

### 诊断要点

- info 级日志：「收到 QQ 消息」「消息已入队（累计 N 条）」「上游仍在执行，保留 N 条消息」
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

- **A. 上游忙时把消息直接投进上游 inbox。** `ctx.session.prompt` 本来就只是入队
  （返回 `SessionInboxUser`），消息进上游 inbox 后由上游自己排队执行；本地只留还没投过
  prompt 的消息。状态只以上游为准。风险：上游那次执行不结束，inbox 里的消息同样不会跑，
  但状态是干净的，TUI 里能看到；而且插件「一个会话同时只跑一轮」的假设会被打破，
  发送守卫需要配合方案 D 一起改。
- **B. 结束信号只认上游事件。** 删掉 `sessionRunning()` 的轮询判定，把
  `session.execution.succeeded` / `session.execution.interrupted` / `experimental.idle`
  作为唯一的轮次结束依据，watchdog 只做兜底。风险：漏掉事件就再也投不出去
  （上游 2.2.5 就只在执行结束时发 `session.execution.succeeded`）。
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

- `src/session/manager/turns.ts`、`src/session/manager/delivery.ts`：`upstreamBusy()`、`deliver()`、
  `sessionRunning()`、`upstreamRunning()`。
- `src/index.ts`：上游事件订阅、`scheduleMessage`、`handleMessage`。

## 日记生成会话长期复用，上下文只增不减（已修复）

### 现象

- 每天的自动生成都复用同一个上游会话，提示词叠在旧上下文上。
- 运行足够久之后，生成请求会因超出模型上下文而持续失败。

### 处理

2026-11-29 落地候选方案 A（按天换生成会话）：

- 生成会话按**运行日期**分：同一天里的几轮生成复用同一个会话；跨天时新建一个会话，
  并把前一个用 `ctx.session.remove()` 删掉，上下文每天重置。
- 状态源：上游会话的 `metadata`（`qqDiarySummary: true` 与 `qqDiaryDate: "<YYYY-MM-DD>"`）
  加上 `ctx.storage` 里记的 `{ date, sessionID }`。
- 存储里旧版本留下的「只有会话 ID、没有日期」的记录一律作废：换天时连着旧会话一起清掉，
  不留孤儿会话。

### 残留

- 同一天内多轮生成仍复用同一个会话：一天里生成次数很多时，上下文还是会涨。
  兜底是候选方案 F（轮次上限），暂未实现。
- 单次生成仍然只有 120 秒超时，没有别的超时策略。

### 其它候选方案（未采用）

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

### 相关代码位置

- `src/diary/summary.ts`：`ensureSession()`、`resolveSession()`、`readStoredSession()`、
  `writeStoredSession()`、`removeSession()`、`findSummarySession()`、
  `DIARY_SUMMARY_SESSION_KEY`、`DIARY_SUMMARY_DATE_MARKER`。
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
- `src/session/manager/handover-flow.ts`：`exportHandover()`、`adoptHandover()`。
- `src/index.ts`：`lease.handover(...)` 的实例交接点。

## 不支持降级：降级到旧版本会丢掉全部会话绑定

### 结论

**降级不受支持。** 新版写的绑定是 `{ sessionID, at }` 对象格式，旧版只认字符串格式；
降级后旧版本读不到任何绑定，每个聊天都会新建会话，旧会话成为机器人再也看不见的孤儿。

降级前先对涉及的聊天执行 `/reset`（解绑并删除会话），让旧版本从干净状态开始。
这一取舍已经写进发布说明，不再维护一份旧格式的绑定表。

### 现象

- 插件降级到旧版本后，所有聊天都新建了会话，历史全留在旧会话里成了孤儿。
- 旧版本回写共享状态时，会把新版本写的绑定整表覆盖掉。

### 触发条件

1. 新版本已经把绑定写成 `{ sessionID, at }` 对象格式（`src/session/manager/storage.ts` 的 `writeBindings()`）。
2. 回退到 `27a46fc` 之前的版本，且没有先 `/reset`。

### 根因

- 旧版（`27a46fc^`）读绑定只认字符串：`git show 27a46fc^:src/session/manager.ts` 第 443 行
  `typeof value !== "string"` 就跳过；写回时整表覆盖成 `Record<string, string>`（同文件第 515-519 行）。
- 新版写的是对象，旧版读不了 → 所有绑定被跳过 → 每个聊天都新建会话。
- 反方向没问题：新版读旧格式由 `parseBindings()` 兼容，旧格式版本记 0。

### 影响

- 每个聊天都新建会话，上下文从头开始；旧会话成为机器人再也看不见的孤儿。
- 旧版回写时把新格式整表覆盖成字符串，版本信息与墓碑语义一起丢失。

### 诊断要点

- 降级后日志里大量「已投递消息到会话」但会话 ID 都是新的。
- 共享状态里 `bindings` 的值从对象变成字符串。

### 处理

- 降级前先 `/reset` 相关聊天；不做兼容层（不再维护一份旧格式的绑定表）。

### 相关代码位置

- `src/session/storage-schema.ts`（`parseBindings()`）、`src/session/manager/storage.ts`（`writeBindings()`）。

## 依赖树里的 tar 7.x 有已知漏洞，暂不升级

### 现象

- `bun audit --production --audit-level=high` 报出 21 条 high 级别的 `tar` 通告，全部落在 `tar@7.5.24`。
- CI 改用 `bun run audit:prod`：同一条审计命令，额外逐条 `--ignore` 上面这些通告，才走得过去。

### 触发条件

1. 依赖树里有 `tar@7.x`：`@opencode/plugin > @opencode/util > @npmcli/arborist > ... > tar`。
2. 跑不带 `--ignore` 的 `bun audit --production --audit-level=high`。

### 根因

- 21 条通告覆盖 `tar` 7.x 的多个区间（`>= 7.5.0, < 8.0.0` 到 `< 8.0.2`），只在 `tar@8` 才修得掉。
  最新出现的两条是 `GHSA-5qxq-cgm8-6j7r` 与 `GHSA-343g-5v7x-x325`（均 `<8.0.0`）：
  深符号链接的 linkpath 在异步解包时走到平方级的 `getDirs`，造成无法捕获的堆耗尽；
  与其余通告同属解析器的内存上限一族，同样要解压不可信归档才谈得上被利用。
- `tar@8` 是破坏性重写：`x` 变成 `extract` 的别名、`c` 变成 `create` 的别名，两者都返回 Promise，不再是流。
- `pacote@21.5.1` 还在用流式接口：`lib/fetcher.js` 里 `tar.x(...)` 之后 `tarball.pipe(extractor)`，
  `lib/dir.js` 里 `tar.c(...).on("error", ...).pipe(stream)`，强行换成 8.x 会让
  `@opencode/util` 的 npm 安装路径直接崩掉。
- 上游暂时给不出解法：`@opencode/plugin` 与 `@opencode/util` 的最新发布版都还是 2.4.3，
  仍然钉住 `pacote@21.5.1` 与 `@npmcli/arborist@9.4.0`；把整条链换成大版本也没用，
  `pacote@22.0.1` 依赖的仍是 `tar@^7.4.3`，`node-gyp@13.1.0` 依赖的仍是 `tar@^7.5.7`。
  要清掉通告只能把 `tar` 本身覆盖成 8.x，而这条路会踩到上面 `pacote` 的流式接口。
- 降到 `tar@7.5.21` 也不干净：那个版本上另有 6 条通告。

### 影响

- 插件自身不直接调用 `tar`：受影响的是 `@opencode/util` 用 npm 风格安装扩展时的解包环节，属上游的传递依赖。
- 通告针对的是 tar 的解析器（PAX / GNU 长名、超长路径的内存上限等），要在解压不可信归档时才谈得上被利用；
  这条路径由上游触发，不在插件的输入面内。

### 诊断要点

- `bun audit --production --audit-level=high` 输出里的 `tar` 一栏。
- `bun why tar` 看清楚是哪条依赖链把它拉进来的。

### 处理

- 暂不升级 tar：等上游 `@opencode/util` 换到兼容 tar 8 的 `pacote` 版本再一起升。
- CI 改用 `bun run audit:prod`：被忽略的 21 条通告逐条写在 `package.json` 的脚本里，
  其余任何新通告仍然会让 CI 变红。上游修好后把这个脚本改回原样。

### 相关代码位置

- `package.json`：`audit:prod` 脚本。
- `.github/workflows/ci.yml`：审计步骤。
