# 多实例（多 location）下的机器锁与状态面板争用分析

> 状态：分析完成，未改动代码。

审计对象：`src/bot-lock.ts`（机器级锁）、`src/panel/server.ts`（状态面板）、`src/index.ts`（实例的认领与接管流程）、
`src/runtime/*`（同进程内的运行时共享），以及这些组件在「一个 opencode 进程加载多个 location」时的相互干扰。

审计依据：`temp.txt` 中的两条线上报错（状态面板启动失败、机器人连接锁失效）；线上设备上的插件日志
`~/.local/state/opencode-qq-bot/logs/qq-bot-2026-12-03.log`、上一版本的 `qq-bot-2026-12-02.log`、
opencode 服务日志 `~/.local/share/opencode/log/opencode.log`；以及本仓库代码与 `@bybrave/proper-lockfile2` 的实现。

审计时间：2026-12-03。

修复时间：未修复。本文只做分析与方案，不含任何源码、测试或配置改动。

## 结论汇总

| #   | 现象 / 报错                                                                           | 直接原因                                                                                           | 深层原因                                                                                                          | 处理建议                                                                               |
| --- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | `启动状态面板失败 Failed to start server. Is port 7391 in use?`                       | 面板端口 7391 被另一个实例占着；`PanelServer.bind()` 的 EADDRINUSE 重试（5 次 × 500 ms）耗尽后抛出 | 面板是「每个 location 实例一个」的资源，但端口是全局唯一的：面板与机器锁没有绑定生命周期，失锁的实例不会停面板    | 最小：失锁即停面板（见 M1）+ 加长绑定重试窗口（M2）；结构：面板改成进程级单例（见 S1） |
| 2   | `机器人连接锁失效，停止接收 QQ 消息 Unable to update lock within the stale threshold` | proper-lockfile2 的心跳发现锁目录 mtime 变了，判定锁被夺走（ECOMPROMISED）                         | 设备上 opencode 进程会整体冻结 100–230 秒，30 秒心跳被饿到超过 120 秒过期阈值；另一个实例随后按「过期锁」重新接管 | 最小：以持有者令牌文件为准（M3）+ 放宽过期阈值；结构：心跳移出阻塞的事件循环（S3）     |
| 3   | 面板能被访问，但展示的是没有机器锁的旧实例；真正收消息的实例没有面板                  | 失锁只清了 `botLock`，没有停面板（`claimBot()` 的 `onCompromised`）                                | 面板归属与锁归属是两套独立的生命周期                                                                              | 同 M1 / S1 / S4                                                                        |

## 现象与证据

`temp.txt` 里的两条报错（原文）：

```
[2026-12-02T18:54:59.298Z] ERROR [qq-bot] 启动状态面板失败
    Error: Failed to start server. Is port 7391 in use?
        at serve (unknown)
        at node:_http_server:438:35
        at node:_http_server:410:33
        at .../node_modules/@cmach_socket/opencode-qq-bot/src/panel/server.ts:227:18
        at bind (.../src/panel/server.ts:216:19)
        at serve (.../src/panel/server.ts:171:15)
        at apply (.../src/panel/server.ts:147:20)
        at reconcile (.../src/panel/server.ts:113:15)
        at start (.../src/panel/server.ts:89:5)

[2026-12-02T18:52:53.692Z] ERROR [qq-bot] 机器人连接锁失效，停止接收 QQ 消息
    Error: Unable to update lock within the stale threshold
        at node_modules/@bybrave/proper-lockfile2/lib/lockfile.js:200:29
```

两条报错都出现在同一台设备、同一时间窗内，属于同一次「多实例争用」事件的两面。

## 机制说明（代码事实）

### 三个资源的归属

| 资源                    | 谁创建                                        | 谁续租 / 持有                      | 代码位置                                           |
| ----------------------- | --------------------------------------------- | ---------------------------------- | -------------------------------------------------- |
| 机器级锁（目录 + 令牌） | 每个 location 实例都可以申请                  | 持锁实例每 30 秒续租一次           | `src/bot-lock.ts` 的 `acquireBotLock()`            |
| 状态面板（HTTP 7391）   | **持锁实例**在 `setup()` 里启动 `PanelServer` | 与锁无关，直到该实例的清理流程执行 | `src/index.ts` 的 `setup()`；`src/panel/server.ts` |
| QQ 消息消费             | **持锁实例**                                  | 与锁绑定：心跳判定失锁即停收       | `src/index.ts` 的 `claimBot()` / `canSend()`       |

### 关键参数（已验证）

- 锁本体是目录 `path.join(os.tmpdir(), "opencode-qq-bot.lock")`；持有者令牌写在**同级的** `${lockPath}.holder`
  （32 位十六进制，原子写 + rename），因此写令牌不会改动锁目录的 mtime。
- `STALE_MS = 120_000`（过期阈值），`UPDATE_MS = 30_000`（心跳周期）。proper-lockfile2 内部会把 `update`
  夹到 `[1000, stale/2]`，这里取 30 秒。
- 面板端口默认 7391，监听 `::`；绑定失败时重试 5 次、间隔 500 ms（`PORT_RETRY_TIMES` / `PORT_RETRY_INTERVAL_MS`），
  全部失败后抛出原始错误。
- 认领定时器：每 30 秒检查一次 `botLock === undefined && Date.now() >= retryNotBefore`。
- 清理顺序（`src/cleanup.ts`）：面板 35 → NapCat 连接 120 → 机器锁 130 ⇒ 正常交接时端口先释放、锁后释放。

### 两条报错各自的触发条件（已验证）

**面板端口冲突**：`PanelServer.bind()` 监听时拿到 EADDRINUSE，打印
`面板端口 :::7391 被占用，稍后重试（n/5）` 并 `await delay(500)`；5 次用尽后把错误抛给调用方，
而 `setup()` 里的调用点写的是 `await panel.start().catch(error => logger.error("启动状态面板失败", error))`
——**面板失败不会中断接管**，所以会出现「没有面板但仍在收消息」的实例。

**机器锁失效**：proper-lockfile2 的心跳每次都 `stat` 锁目录并与自己记录的 mtime 比较，
不一致就抛 `Unable to update lock within the stale threshold`（ECOMPROMISED）并回调 `onCompromised`。
设备日志的堆栈正好落在 `lockfile.js:200` 的这个比较分支上。

### 实例之间是怎么互相干扰的（已验证）

1. **反复争用端口**：面板是每个实例一份，端口只有一个。v2.0.1 时期 `panel.start()` 在初始化路径里、
   **先于**认锁执行，于是每个 location 实例都去抢 7391（12-02 的日志里 440 次「端口被占用」、76 次「启动状态面板失败」）。
   v2.2.0 把它挪进 `setup()`（只有持锁者才启动），风暴消失，但留下了下一条。
2. **租约过期 + 抢锁**：同一进程内多个实例共享一个事件循环。设备上 opencode 进程会整体冻结 100–230 秒，
   30 秒心跳因此停摆，锁目录 mtime 的年龄超过 120 秒过期阈值 → 另一个实例把锁当成过期锁重新接管
   （proper-lockfile2 的 reclaim 会重建目录，mtime 随之改变）→ 原持有者的下一次心跳发现 mtime 变了 → ECOMPROMISED。
3. **失锁不收尾**：`onCompromised` 只做三件事：打日志、把 `botLock` 置空、把 `retryNotBefore` 推后 30 秒、
   通知同进程其它实例可以接手（`notifyLockReleased()`）。**它不会停面板，也不会做资源清理**。
   于是「旧实例占着 7391 却已经不持锁」「新实例拿到锁却绑不上 7391」同时成立。
4. **重试与退避**：失锁后 30 秒内不再认领（`retryNotBefore`）；认领定时器每 30 秒轮询一次；
   面板绑定只重试 2.5 秒就放弃。

## 时间线

时间均为 UTC。插件日志文件按**本地日期**命名，条目按调用时刻写入（`src/logger.ts` 在调用时取
`new Date().toISOString()`），但多个实例写同一个文件，**文件内行序不等于时间顺序**，下表已重新排序。

### 2026-12-02（v2.0.1 旧代码：面板在认锁之前启动）

- 03:25–07:28 期间持续出现「面板端口 :::7391 被占用」（440 次）与「启动状态面板失败」（76 次）。
- 单个循环的顺序固定为：实例启动 → 面板端口（1/5 … 5/5）→ 启动状态面板失败 → 「同一台机器上已有另一个实例」。
- 该文件最后一次成功绑定面板是 2026-12-01T20:00:55Z。
- 全天 **0 次**「机器人连接锁失效」——旧代码还没有这条日志。

### 2026-12-03（v2.2.0 现行代码：面板只在持锁实例里启动）

| 时间 (UTC)          | 事件                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| 18:34:08            | 插件包被重装（`~/.cache/opencode/npm/@cmach_socket/opencode-qq-bot@latest/1796236448277/`）         |
| 18:34:10            | 两个 location 实例同时启动                                                                          |
| 18:36:01            | 一个实例被卸载（销毁客户端 / 断开连接 / NapCat 连接断开 / 插件已卸载）                              |
| 18:37:52.353        | 实例 A「已占用机器级锁」                                                                            |
| 18:37:52 → 18:41:41 | **229 秒空档**：opencode 进程整体冻结，锁心跳停摆                                                   |
| 18:41:42.057        | 实例 B「已占用机器级锁」——A 的锁已超过 120 秒未续租，被当作过期锁回收                               |
| 18:43:27            | NapCat 连接交接（销毁客户端 / 断开连接：正常关闭）                                                  |
| 18:43:29.179        | 实例 B「状态面板已启动：http://:::7391」                                                            |
| 18:43:34.583        | 实例 A（此时是持锁者）尝试绑面板 → 「面板端口 :::7391 被占用（1/5）」                               |
| 18:43:34.631        | 实例 A「机器人已接管，开始接收 QQ 消息」                                                            |
| 18:43:34 → 18:45:26 | **112 秒空档**：进程再次整体冻结                                                                    |
| 18:45:26.694        | 「面板端口 :::7391 被占用（2/5）」——500 ms 的重试间隔被拖成了 112 秒                                |
| 18:45:26.730        | **ERROR 机器人连接锁失效**（ECOMPROMISED）                                                          |
| 18:45:29.152        | **ERROR 启动状态面板失败 Failed to start server. Is port 7391 in use?**                             |
| 18:45:29.208        | 实例 B「机器人已接管，开始接收 QQ 消息」——**现在收消息的实例没有面板**                              |
| 18:46:13            | opencode 服务重启（日志里的 `run=` id 从 `01ba4f64` 变成 `69a1f506`）→ 旧实例连同它占着的面板被拆掉 |
| 18:46:34.699        | 新实例「状态面板已启动」——端口已释放，这次绑定成功                                                  |
| 18:51:02            | 两个实例再次启动                                                                                    |
| 18:51:02 → 18:52:53 | **111 秒空档**                                                                                      |
| 18:52:53.692        | **ERROR 机器人连接锁失效**                                                                          |
| 18:52:53.719        | 另一个实例「已占用机器级锁」（27 ms 后完成回收）                                                    |
| 18:52:53 → 18:54:40 | **107 秒空档**                                                                                      |
| 18:54:40.618        | WARN「已失去机器人连接锁，不再写共享会话状态」（`src/session/manager.ts` 的 `writable()`）          |
| 18:54:41–18:54:58   | 面板绑定重试 1/5 … 5/5（首两次之间隔 10.3 秒，仍被空档拖慢）                                        |
| 18:54:59.298        | **ERROR 启动状态面板失败**                                                                          |
| 18:54:59.347        | 实例接管，开始接收 QQ 消息（无「NapCat 已连接」日志 ⇒ 复用了已有连接）                              |
| 20:00:05.331        | 实例「已占用机器级锁」                                                                              |
| 20:00:06–20:00:08   | 面板绑定重试 1/5 … 5/5（间隔正常 500 ms）                                                           |
| 20:00:09.163        | **ERROR 启动状态面板失败**                                                                          |
| 20:00:16.599        | WARN「已失去机器人连接锁，不再写共享会话状态」                                                      |
| 20:00:35.336        | **ERROR 机器人连接锁失效**（日志至此结束，此后锁目录 mtime 仍在推进，说明心跳存活）                 |

当天合计：启动状态面板失败 3 次、机器人连接锁失效 3 次、已失去机器人连接锁 2 次、状态面板已启动 2 次、
面板端口被占用 15 次、已占用机器级锁 5 次、机器人已接管 5 次、已有另一个实例 8 次。

### 关键观察

- **空档不是日志假象**：opencode 服务日志的间隔与插件日志**完全对应**
  （18:41:42→18:43:27 共 105.8 秒、18:43:34→18:45:26 共 112.1 秒、18:51:02→18:52:53 共 111.2 秒、
  18:52:53→18:54:40 共 106.7 秒、18:48:51→18:50:43 共 111.5 秒），
  整个 opencode 进程（服务 + 插件）一起冻结 ⇒ 与插件无关，是设备/宿主的停顿。服务日志里 11-30 至今还有
  100–120 秒及 300/600/900/1200 秒级的同类间隔，属于该设备的长期特征。
- **每次「面板启动失败」都紧跟一次「机器锁失效」**，且失败的都是**当时真正持有锁**的实例——
  也就是说面板与消息消费在这一刻分别落在两个实例手里。
- 一次 opencode 服务重启（18:46:13）会让所有实例重建、旧实例连同它占着的面板一起消失，端口随之释放，
  这也解释了为什么那次之后的绑定会成功。

## 直接原因

1. **报错一（面板端口冲突）**：`PanelServer.bind()` 绑定 7391 时遇到 EADDRINUSE。
   Bun 的 `node:http` 会把 EADDRINUSE 转成 `Failed to start server. Is port 7391 in use?`，
   错误经 `bind → serve → apply → reconcile → start` 冒泡到 `setup()` 的 `.catch`，被记成「启动状态面板失败」。
   端口被占，是因为**另一个 location 实例已经绑着它**（同一个进程、同一份端口）。
2. **报错二（机器锁失效）**：心跳比对锁目录 mtime 时发现值变了，判定锁已被别人接管，抛 ECOMPROMISED。
   mtime 变化来自 proper-lockfile2 的过期锁回收（重建目录 ⇒ 新 mtime）。
3. **两者叠加的后果**：失锁的实例不停面板，仍然占着 7391；新持锁实例绑不上端口，于是**面板成了孤儿**。

## 深层原因

1. **面板的生命周期与锁的生命周期脱钩**。`panel.start()` 在 `setup()` 里启动、只在正常清理流程里停止；
   `onCompromised`（`src/index.ts`）与 `RuntimeStart.onFailure` 都只处理锁，不处理面板。
   违反 `docs/reference/security-baseline.md` 不变量 #10「面板由持锁者提供」的意图。
2. **租约窗口小于设备停顿窗口**。心跳 30 秒、过期 120 秒，而设备实际会冻结 100–230 秒；
   于是在「进程活着但没跑事件循环」的语义下，锁被误判为过期并被抢占。
3. **面板是 per-instance 资源，端口是全局资源**。仓库里已有「进程级单例」的先例（`src/instance.ts` 的
   `napcatOwner()`），面板没有跟进。
4. **一次误判会自我放大**：失锁 → 面板没停 → 新持锁者绑不上 → 新持锁者日志报「启动状态面板失败」→
   运维看到的是「面板坏了」，实际是「面板属于一个已经不收消息的实例」。

## 现场验证（线上设备）

设备：Android aarch64，Termux + `proot-distro login napcat`，插件以 `cmach_halo` 身份运行在
`~/.cache/opencode/npm/@cmach_socket/opencode-qq-bot@latest/`。核实命令：

```bash
ssh -o BatchMode=yes -p 8022 u0_a541@home.cmach.qzz.io \
  "proot-distro login napcat -- su - cmach_halo -c '...'"
```

已验证的事实：

- 容器内只有 **一个** `opencode serve --hostname :: --port 4096`（PID 4845），NapCat/Chromium 另起进程。
  所以「多实例」来自 **同一个 opencode 进程加载了 6 个 location**（`/home/cmach_halo`、
  `.../opencode-qq-bot`、`.../opencode-qq-bot/workspace`、三个 `chats/<群或私聊>/workspace`），
  它们共享一个事件循环、一个机器锁、一个面板端口——这与日志里每次出现 6 条「已注册 QQ 工具」吻合。
- 容器内的 `os.tmpdir()` 是容器自己的 `/tmp`（与宿主 Termux 的 `/tmp` 不是同一棵树）；
  锁目录 `/tmp/opencode-qq-bot.lock` 与令牌文件 `/tmp/opencode-qq-bot.lock.holder` 都在这里。
- **面板确实在服务，但服务它的是没有机器锁的实例**：
  `curl http://127.0.0.1:7391/` 返回 200，`/api/config` 返回 401（鉴权正常）；
  而当前令牌文件的内容是 `a0d40b7e77ea7896e1a1831483021bea`，其 mtime 为
  `2026-12-03 04:00:05.323719682 +0800`（= 20:00:05Z），正是那次**绑定失败**的认领。
  锁目录 mtime 当时仍是新的（心跳存活），目录内为空。
- **不是 mtime 精度问题**：文件时间戳是纳秒级，锁目录 mtime 恰好是 `.225000000`
  （proper-lockfile2 用 `utimes` 写入的整毫秒值），探测到的是毫秒精度且与心跳记录值一致
  ⇒ 设备上 ECOMPROMISED 确实意味着锁目录被重建过，不是舍入误差。
- `~/.config/opencode/opencode.json` 里已设置 `experimental.location_idle_timeout: false`
  ⇒ 实例的加载/卸载波动来自插件重装与服务重启，不是空闲超时。
- v2.0.1 与 v2.2.0 的差异已用 `git show e0ed3e5:src/index.ts` 核对：旧版本 `panel.start()` 在初始化路径里、
  位于 `claimBot()` 之前（注释写着「面板没起来不影响机器人主体运行」），新版本挪进了 `setup()`。

## 复现步骤

两条报错都用**仓库自身的代码**在本地复现成功（脚本放在 `/tmp/opencode/repro/`，未进入仓库）。

### 复现报错一：面板端口冲突

`/tmp/opencode/repro/panel-conflict.ts`：用真实的 `PanelServer` 连起两个实例（`host: "::"`、`port: 7391`）。

```bash
bun /tmp/opencode/repro/panel-conflict.ts
```

预期输出：第一个实例打印「状态面板已启动：http://:::7391」；第二个实例打印
「面板端口 :::7391 被占用，稍后重试（1/5）…（5/5）」，随后 `panel.start()` 抛出
`Failed to start server. Is port 7391 in use?`，堆栈与 `temp.txt` 完全一致
（`at serve (unknown) / at node:_http_server:438:35 / at node:_http_server:410:33`）。

### 复现报错二：机器锁失效

`/tmp/opencode/repro/lock-holder.ts` 用 `acquireBotLock()` 拿到锁后，用
`Atomics.wait(..., 150_000)` 同步阻塞事件循环 150 秒；`/tmp/opencode/repro/lock-stealer.ts`
在 125 秒后调用 `acquireBotLock()`，此时锁目录年龄已超过 `STALE_MS = 120_000`，
proper-lockfile2 走过期锁回收路径（重建目录 ⇒ 新 mtime）。

```bash
bun /tmp/opencode/repro/lock-holder.ts &
bun /tmp/opencode/repro/lock-stealer.ts
```

预期输出：占用方打印「已接管过期的机器级锁」，随后占用方的 `onCompromised` 触发
`Unable to update lock within the stale threshold`（ECOMPROMISED），且 `isHeld()` 变为 `false`。

### 设备侧核对

```bash
# 面板是否在服务 / 鉴权是否生效
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7391/
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7391/api/config

# 锁目录与令牌文件
ls -l --time-style=full-iso /tmp/opencode-qq-bot.lock.holder
stat /tmp/opencode-qq-bot.lock

# 实例数量与 opencode 进程
ps -ef | grep -E 'opencode serve|chromium' | head -20
```

## 修复方案

### 最小改动（低风险，集中在 `src/index.ts` / `src/bot-lock.ts` / `src/panel/server.ts`）

- **M1　面板随锁生死**：在 `src/index.ts` 的 `claimBot()` 里，把 `onCompromised` 回调补成「停面板」。
  失锁即释放 7391，端口不再属于无锁实例；现有清理顺序（面板 35 → 锁 130）保持不变。
  _影响_：失锁后面板短暂不可用（进程内交接本就是瞬时的，靠 `notifyLockReleased()` → `claimTimer.wake()` 触发）；
  _风险_：若之后没有实例重新拿到锁，面板会一直缺席——现状虽然还亮着，但展示的是过期数据。
- **M2　面板绑不上要看得见**：把 `src/panel/server.ts` 的 `PORT_RETRY_TIMES` / `PORT_RETRY_INTERVAL_MS`
  做成可配置，并让重试窗口覆盖设备实测的 100–230 秒停顿；失败时打印明确的
  「面板暂不可用（端口被占用）」而不是笼统的错误堆栈。面板失败仍然不阻断消息消费（保持现状语义）。
  _影响_：面板可能长时间缺席但状态可见；_风险_：绑定重试会占用事件循环，需用异步重试而不是长阻塞。
- **M3　以令牌文件为心跳权威**：失锁回调里重新读 `${lockPath}.holder`——令牌仍是自己，说明锁并未被接管，
  应继续持有（忽略这次误判）；同时把 `src/bot-lock.ts` 的 `STALE_MS` 从 120 秒放宽（例如 300 秒，
  覆盖实测最长 229 秒停顿并留余量），`UPDATE_MS` 保持 30 秒。
  _影响_：设备停顿不再引发误抢占；_风险_：持有者真的崩溃时，接管要等满过期窗口，期间没有消费者。
- **M4　交接时先让旧实例收手**：新实例 `previous.dispose()` 目前最多等 30 秒
  （`src/index.ts` 中与 `delay(CLAIM_RETRY_MS)` 竞速），旧实例可能还占着端口；
  配合 M1/M2，新持有者应当等待而不是直接失败。
  _影响_：交接更稳；_风险_：等待时间变长，需要与 `CLAIM_RETRY_MS` 一并复核。
- **M5　把归属关系打进日志**：明确记录「谁持有机器锁、谁持有面板」，让孤儿面板状态在日志里一眼可见
  （本次排查最费时间的正是「面板在服务但不知道它属于谁」）。

### 结构性改动（跨文件，需先更新安全基线）

- **S1　面板改为进程级单例**：照 `src/instance.ts` 里 `napcatOwner()` 的做法做进程级 `panelOwner`，
  一个进程只有一个 `PanelServer`，从 `runtimeChannel()` 拿当前运行时，由持锁者启动、失锁即停。
  涉及 `src/instance.ts`（新增 owner）、`src/index.ts`（改用 owner）、`src/panel/server.ts`（支持换运行时而不重新绑定）。
  实例之间不再竞争端口，从根上消掉报错一。
- **S2　面板跟随 NapCat 连接属主**：让面板挂在连接属主而不是机器锁上，保证面板展示的永远是真正在收消息的那个实例。
- **S3　心跳移出阻塞的事件循环**：用独立进程/线程或单独续租文件刷新心跳，让事件循环被冻住也不影响租约；
  否则至少要把「租约容忍度依赖宿主停顿上限」写成显式假设。
- **S4　面板状态显式化**：「面板不可用 / 由其它实例持有」在面板与状态接口里都是一种明确状态，
  而不是一台还在服务、但数据早已过期的孤儿服务。

> 注意：`docs/reference/security-baseline.md` 不变量 #10 已经写明「面板由持锁者提供」，
> 按该文件的变更流程，动这块行为前要先更新基线表。

## 未验证与残留风险

- **未验证**：设备上没有做「故意长时间阻塞事件循环」的对照实验（复现是在本地仓库代码上做的）；
  线上空档的具体成因（宿主休眠、Termux 被系统回收、Chromium 抢占等）没有定位到根因。
- **未验证**：18:46:13 的 opencode 服务重启是被动发生（`run=` id 变化 + `failed to load plugin`），
  触发重启的原因未知。
- **残留风险**：即使做了 M1/M3，失锁窗口内仍可能出现「消息短暂无人消费」。
- **残留风险**：放宽 `STALE_MS` 会拉长持有者真崩溃后的接管时间，需与维护者确认可接受的量级。
- **残留风险**：6 个 location 同时加载插件本身会放大资源争用，是否需要在插件侧限制同时存活的实例数量，
  本次没有结论。
- **已知边界**：`docs/reference/known-issues.md` 记录过「运行时只在进程内共享、跨进程不共享」的问题；
  本次的现象全部发生在**同一进程内**，与那条已知问题无关，但两者叠加会让跨进程场景更难排查。

## 证据清单

| 证据                                              | 位置                                                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 两条报错的原始堆栈                                | `temp.txt`                                                                                    |
| 插件日志（v2.2.0 现场）                           | `~/.local/state/opencode-qq-bot/logs/qq-bot-2026-12-03.log`                                   |
| 插件日志（v2.0.1 旧行为）                         | `~/.local/state/opencode-qq-bot/logs/qq-bot-2026-12-02.log`                                   |
| opencode 服务日志（实例加载、停顿间隔、服务重启） | `~/.local/share/opencode/log/opencode.log`                                                    |
| 面板端口冲突复现脚本                              | `/tmp/opencode/repro/panel-conflict.ts`                                                       |
| 机器锁失效复现脚本                                | `/tmp/opencode/repro/lock-holder.ts`、`/tmp/opencode/repro/lock-stealer.ts`                   |
| 锁与面板的实现                                    | `src/bot-lock.ts`、`src/panel/server.ts`、`src/index.ts`、`src/cleanup.ts`、`src/instance.ts` |
| 锁库实现（过期回收与心跳判定）                    | `node_modules/@bybrave/proper-lockfile2/lib/lockfile.js`                                      |
| 相关不变量与历史结论                              | `docs/reference/security-baseline.md`（不变量 #10）、`docs/reference/known-issues.md`         |
