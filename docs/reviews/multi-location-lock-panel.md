# 多实例（多 location）下的机器锁与状态面板争用分析

> 状态：已实现（M1–M5、S1、S2、S4）；S3（心跳移出阻塞的事件循环）未实现。

审计对象：`src/bot-lock.ts`（机器级锁）、`src/panel/server.ts`（状态面板）、`src/index.ts`（实例的认领与接管流程）、
`src/runtime/*`（同进程内的运行时共享），以及这些组件在「一个 opencode 进程加载多个 location」时的相互干扰。

审计依据：`temp.txt` 中的两条线上报错（状态面板启动失败、机器人连接锁失效）；线上设备上的插件日志
`~/.local/state/opencode-qq-bot/logs/qq-bot-2026-12-03.log`、上一版本的 `qq-bot-2026-12-02.log`、
opencode 服务日志 `~/.local/share/opencode/log/opencode.log`；以及本仓库代码与 `@bybrave/proper-lockfile2` 的实现。

审计时间：2026-12-03。

修复时间：2026-12-03。修复记录见文末「实现结果与偏差」。

补充调查：2026-12-03（设备侧根因）——针对停顿与重启两个未解项追加取证，
结论见「设备侧根因调查」小节。

## 结论汇总

| #   | 现象 / 报错                                                                           | 直接原因                                                                                           | 深层原因                                                                                                          | 处理建议                                                                               |
| --- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | `启动状态面板失败 Failed to start server. Is port 7391 in use?`                       | 面板端口 7391 被另一个实例占着；`PanelServer.bind()` 的 EADDRINUSE 重试（5 次 × 500 ms）耗尽后抛出 | 面板是「每个 location 实例一个」的资源，但端口是全局唯一的：面板与机器锁没有绑定生命周期，失锁的实例不会停面板    | 最小：失锁即停面板（见 M1）+ 加长绑定重试窗口（M2）；结构：面板改成进程级单例（见 S1） |
| 2   | `机器人连接锁失效，停止接收 QQ 消息 Unable to update lock within the stale threshold` | proper-lockfile2 的心跳发现锁目录 mtime 变了，判定锁被夺走（ECOMPROMISED）                         | 设备上 opencode 进程会整体冻结 100–230 秒，30 秒心跳被饿到超过 120 秒过期阈值；另一个实例随后按「过期锁」重新接管 | 最小：以持有者令牌文件为准（M3）+ 放宽过期阈值；结构：心跳移出阻塞的事件循环（S3）     |
| 3   | 面板能被访问，但展示的是没有机器锁的旧实例；真正收消息的实例没有面板                  | 失锁只清了 `botLock`，没有停面板（`claimBot()` 的 `onCompromised`）                                | 面板归属与锁归属是两套独立的生命周期                                                                              | 同 M1 / S1 / S4                                                                        |
| 4   | opencode 进程整体停顿 60–200 秒（设备侧）                                             | 事件循环没有被调度：换页 / 内存回收叠加 proot 的 ptrace 拦截                                       | 推断：内存压力 + 多实例抢 CPU；宿主休眠 / doze 已排除（白天同样出现）                                             | 设备侧治理（降并发、内核日志落盘）；插件侧按 M3 容忍租约过期                           |
| 5   | 18:46 看起来像「服务重启」                                                            | 旧进程被突然杀掉，随后新建 tmux 会话 op-11 拉起替代进程                                            | 带外（人工 / 脚本）操作，不是服务自重启；凶手疑似内存压力下的杀进程                                               | 设备侧排查，见「怎么才能把剩下的推断变成结论」                                         |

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

- 容器内当前只有 **一个** `opencode serve --hostname :: --port 4096`（PID 4845），NapCat/Chromium 另起进程。
  但设备上另有 **12 个 tmux 会话** `op-0` … `op-11`，每个会话原本各跑一个 opencode server（每个 location 一个），
  目前只剩 PID 4845 活着 ⇒ 「多实例」其实有两层：
  - **进程内**：同一个 opencode 进程加载了 6 个 location（`/home/cmach_halo`、`.../opencode-qq-bot`、
    `.../opencode-qq-bot/workspace`、三个 `chats/<群或私聊>/workspace`），
    共享一个事件循环、一个机器锁、一个面板端口——与日志里每次出现 6 条「已注册 QQ 工具」吻合；
  - **跨进程**：多个 opencode server 并存（tmux 会话 op-0 … op-11），
    它们共享同一个容器 `/tmp`，因此争的是同一把机器锁和同一个面板端口。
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

## 设备侧根因调查（2026-12-03 追加）

针对上一版留下的两个未解项——「设备停顿的根因」与「18:46 那次重启的触发原因」——做了设备侧取证。

### 停顿的性质（已验证）

- 停顿是 **opencode server 进程的整进程停顿**（该进程同时承载 qq-bot 插件）：
  停顿窗口内服务端日志与插件日志**同时**没有一行输出；停顿前已收到的请求在停顿结束后才被应答，
  `http.span` 恰好等于停顿长度——106 377 ms（18:41:42.014→18:43:27.815Z）、
  120 900 ms（18:51:02.336→18:52:53.566Z）、107 194 ms（18:52:53.735→18:54:40.478Z）、
  约 111 500 ms（18:48:51.790→18:50:43.286Z）。
  ⇒ 事件循环**没有被调度**（阻塞或被换下），既不是日志假象，也不是进程死亡后重启。
- 2026-12-03 的停顿窗口（本地 CST）：00:28、02:31、02:34、02:41、02:43、02:45、02:46、02:47、02:48、02:51、
  02:52、02:55、03:13、03:15、03:16、03:19、03:20、03:55、03:56、04:00、04:14 —— 密集集中在夜间 02:30–04:15，
  之后到日志结束（05:33）不再出现。
- 12-02 **白天**也有同类 60–200 秒间隔（本地 12:07–12:27、15:28–15:40、20:39、23:37）
  ⇒ **宿主休眠/doze 不可能是唯一原因**。
- 整份 11-09→12-02 日志的间隔直方图：大量 45–130 秒，另有 305–309、606–611、907–910、1208–1213、1510–1514 秒
  的簇（约 101 秒的整数倍）——后者多是无事件的空闲期，不属于停顿。

### 设备状态取证（已验证）

| 检查项                       | 结果                                                                                         | 含义                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `uptime`                     | up 96 days, 19:55                                                                            | 设备没有重启过，18:46 不是重启导致       |
| `dumpsys power`              | `mWakefulness=Dozing`、`mUseAutoSuspend=true`、`mHalAutoSuspendModeEnabled=true`             | 开机了 suspend-to-idle（夜间会进 idle）  |
| `dumpsys power` 唤醒锁       | `PARTIAL_WAKE_LOCK 'termux:service-wakelock'`（已持有 16 天）                                | Termux 让 CPU 不进 suspend-to-RAM        |
| `dumpsys deviceidle`         | `mDeviceIdleWhitelist` 含 Termux uid 10541                                                   | Termux 在 Doze 白名单里，不受 idle 限制  |
| `dumpsys activity processes` | Termux `curProcState=4`（前台服务）、`isFrozen=false`                                        | 检查时刻 Android freezer 没有冻结 Termux |
| `free -m`                    | 总 7518 MB / 已用 4070 MB / **空闲 138 MB** / swap **已用 1533 MB**                          | 内存吃紧、已在换页                       |
| 进程表                       | opencode PID 4845：RSS 750 MB；NapCat 的 Chromium 主进程连续 CPU 14:49:57（≈ 一个核的 88 %） | CPU 与内存都被长期占用                   |
| `logcat -g`                  | main/system/kernel 各 256 KiB，已消耗约 250 KiB                                              | 只保留约 1 小时日志                      |

⇒ **Termux 回收 / 宿主休眠被排除为主因**：Termux 持有长期 PARTIAL_WAKE_LOCK 且在 Doze 白名单内，
检查时也没有被 freezer 冻结；而且白天同样出现同类停顿。
⇒ 但**设备层面的内核证据已经不可恢复**：事发窗口在 02:30–04:15（约 12–15 小时前），
logcat 缓冲区只留最近 1 小时，`logcat -b kernel` 过滤 oom/kill/suspend/freez 无结果，
`dumpsys meminfo` 与 `dumpsys batterystats --history` 均无输出，`/proc/uptime` 对 Termux 应用不可读。

### 18:46 那次「重启」的触发原因（已验证 + 推断）

已验证：

- 旧进程（run id `01ba4f64`）在 18:45:27.963Z 断掉，**没有** `message="shutdown started" signal=SIGINT`
  （日志里其它正常重启都有这一行，例如 12-01T15:24:22.173Z），插件日志也没有「插件已卸载」清理行
  ⇒ 旧进程是**被突然杀掉**的，没有走清理流程。
- 18:46:13.369Z 出现一条新的 `message="cli starting" version=2.2.6 args="[\"serve\",\"--hostname\",\"::\",\"--port\",\"4096\"]" role=cli`，
  run id 变为 `69a1f506`；现存的 opencode 进程 PID 4845（17:56 时 ELAPSED 15:13 ⇒ 约 02:43–02:45 CST 启动）
  正是这个新实例，父进程是一个 16 天前的 zsh（PID 11460，在 tmux 里）。
- tmux 会话 `op-11` 的创建时间是 **2026-12-03 02:45:51 CST**（epoch 1796237151），
  正好在新 CLI 启动前约 20 秒；op-10 是 2026-12-02 15:26:28 创建的，其 opencode 进程死在 02:41–02:54 的停顿簇里。
  设备上共 12 个会话 `op-0` … `op-11`（最早 11-17），每个会话都对应一个 location 的 opencode server，
  `tmux list-panes -a` 里每个 pane 的 `pane_current_command` 都是 opencode，但目前只有 PID 4845 活着。

推断：

- ⇒ **这次不是「服务自己重启」**：旧进程被杀之后，是**新建了一个 tmux 会话（op-11）**把替代进程拉起来的，
  属于冻结窗口内的**带外（人工/脚本）操作**，而不是 opencode 自身的重启逻辑，也不是插件触发的。
- 究竟是谁/什么杀了旧进程**无法证明**（内核日志已过期回收）。目前最可能的是**内存压力下的杀进程**：
  swap 已用 1.53 GB、空闲内存只有 138 MB、Chromium 连续 16 天占着约一个核、opencode 自身 RSS 750 MB；
  设备主人此前专门写过 `~/mc-restart.sh`（「把 Minecraft 服务器的堆从 -Xms2G -Xmx4G 降到 -Xms1G -Xmx2G（腾内存给 NapCat）」），
  说明这台手机的内存压力是**长期存在的已知问题**。
- 停顿的成因同样只能给出**推断**：内存回收 / 换页导致的长阻塞，被 proot 的 ptrace 系统调用拦截放大，
  再叠加 12 个 opencode 实例抢同一份内存与 CPU。夜间密集、白天偶发，与 Android auto-suspend
  （suspend-to-idle）开启后的行为相符，但这只是相关性，不是因果证明。

### 怎么才能把剩下的推断变成结论

1. 在**容器外**（宿主 Termux）跑一个 1 秒一次的心跳并落盘：停顿时如果宿主心跳也停 ⇒ 设备级冻结；
   只有容器内停 ⇒ 容器/进程级问题。
2. 持久化内核日志：`logcat -b kernel -v time > ~/kernel.log`（或 `dmesg -w`）长期落盘，
   事后可查 `lowmemorykiller`/`oom`/`suspend`/`freeze` 记录。
3. 采集每个进程的 CPU 时间与 major fault 计数（`/proc/<pid>/stat` 的 `min_flt`/`maj_flt`），
   停顿前后对比即可判断是不是换页拖垮的。
4. 先把并发实例数量降下来（12 个 tmux 会话里已有 11 个是死的），减少内存与 CPU 争用，
   再看停顿是否消失——这同时也是插件侧需要面对的现实。
5. `experimental.location_idle_timeout` 已经是 `false`，与本次停顿无关，不必再查。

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
  线上停顿的**内核级成因不可恢复**（logcat 只留约 1 小时，事故窗口已过），
  目前只能给出推断：内存压力 / 换页 + proot 的 ptrace 拦截放大 + 多实例争抢 CPU 与内存，
  夜间密集与 auto-suspend 开启后的行为相关，但未证明因果。
- **已定位（部分）**：18:46 那次「重启」不是服务自重启——旧进程被突然杀掉（无 SIGINT、无清理日志），
  随后**新建 tmux 会话 op-11**（02:45:51 CST）把替代进程拉起，属带外操作。
  **凶手仍未证实**（内核日志已过期），内存压力下的杀进程是目前最可能的解释。
- **残留风险**：即使做了 M1/M3，失锁窗口内仍可能出现「消息短暂无人消费」。
- **残留风险**：放宽 `STALE_MS` 会拉长持有者真崩溃后的接管时间，需与维护者确认可接受的量级。
- **残留风险**：多 location（进程内 6 个）＋ 多 opencode 进程（tmux 会话 op-0…op-11）同时加载插件会放大资源争用，
  是否需要在插件侧限制同时存活的实例数量，本次没有结论。
- **残留风险**：设备上还有 11 个已死的 tmux 会话残留着旧输出，排查时要先分清「哪个会话的哪个进程」。
- **已知边界**：`docs/reference/known-issues.md` 记录过「运行时只在进程内共享、跨进程不共享」的问题；
  本次的现象发生在**同一个 opencode 进程内的多个 location**，与那条已知问题无关，
  但设备上跨进程的多个 opencode 实例（tmux 会话）会进一步放大锁与面板的争用。

## 证据清单

| 证据                                                                                                                   | 位置                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 两条报错的原始堆栈                                                                                                     | `temp.txt`                                                                                    |
| 插件日志（v2.2.0 现场）                                                                                                | `~/.local/state/opencode-qq-bot/logs/qq-bot-2026-12-03.log`                                   |
| 插件日志（v2.0.1 旧行为）                                                                                              | `~/.local/state/opencode-qq-bot/logs/qq-bot-2026-12-02.log`                                   |
| opencode 服务日志（实例加载、停顿间隔、服务重启）                                                                      | `~/.local/share/opencode/log/opencode.log`                                                    |
| 面板端口冲突复现脚本                                                                                                   | `/tmp/opencode/repro/panel-conflict.ts`                                                       |
| 机器锁失效复现脚本                                                                                                     | `/tmp/opencode/repro/lock-holder.ts`、`/tmp/opencode/repro/lock-stealer.ts`                   |
| 锁与面板的实现                                                                                                         | `src/bot-lock.ts`、`src/panel/server.ts`、`src/index.ts`、`src/cleanup.ts`、`src/instance.ts` |
| 锁库实现（过期回收与心跳判定）                                                                                         | `node_modules/@bybrave/proper-lockfile2/lib/lockfile.js`                                      |
| 设备侧取证（uptime / dumpsys power / deviceidle / activity processes / logcat -g / free -m / tmux list-sessions / ps） | 现场命令输出，见本文「设备侧根因调查」小节                                                    |
| 相关不变量与历史结论                                                                                                   | `docs/reference/security-baseline.md`（不变量 #10）、`docs/reference/known-issues.md`         |

## 实现结果与偏差

2026-12-03 按本文的方案落地，代码与测试如下。

| 方案 | 落地情况                                                                                                                      | 落点                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| M1   | 已做：失锁复核后一律让出面板（`panel.release()`），面板端口不再由无锁实例占着；清理顺序仍是面板先于锁释放                     | `src/runtime/lock-guard.ts`、`src/index.ts`                                              |
| M2   | 已做：绑定重试窗口拉长到 120 × 2 秒，覆盖实测的 100–230 秒停顿；面板起不来时状态是 `unavailable` 并带原因，面板不阻断消息消费 | `src/index.ts`（`PANEL_RETRY_TIMES` / `PANEL_RETRY_INTERVAL_MS`）、`src/panel/server.ts` |
| M3   | 已做：心跳异常先复核归属（令牌文件仍是自己的就按误报处理，交还锁后重新认领）；过期阈值从 120 秒放宽到 300 秒，心跳仍是 30 秒  | `src/runtime/lock-guard.ts`、`src/bot-lock.ts`                                           |
| M4   | 已做：面板是进程级单例，换持有者时先关旧服务再起新服务，端口先释放再绑定                                                      | `src/panel/owner.ts`                                                                     |
| M5   | 已做：面板状态与归属进日志（`本实例提供状态面板` / `已让出状态面板` / `机器级锁心跳误报`），面板状态也能在状态接口里看到      | `src/index.ts`、`src/panel/status.ts`                                                    |
| S1   | 已做：面板改成进程级单例（`panelOwner()`），一个进程只有一个 `PanelServer`；实例之间不再抢端口                                | `src/panel/owner.ts`、`src/instance.ts`                                                  |
| S2   | 已做：面板只由持锁实例提供，持锁者换手时面板跟着换（进程内瞬时，跨进程走机器锁交接）                                          | `src/index.ts`、`src/panel/owner.ts`                                                     |
| S3   | **未做**：心跳仍在宿主事件循环上；设备上进程冻结 100–230 秒时，心跳仍会停摆，只是 300 秒的过期窗口足够容忍这一次停顿          | —                                                                                        |
| S4   | 已做：面板状态显式化（`starting` / `ready` / `unavailable` / `disabled` + 原因 + 是否仍持锁），状态页同步显示                 | `src/panel/runtime.ts`、`src/panel/status.ts`、`web/src/routes/StatusPage.svelte`        |

配套改动：

- `src/bot-lock.ts`：`acquireBotLock()` 支持 `staleMs` / `updateMs` 覆盖；新增 `revalidateBotLock()`（复核归属）
  与 `discardBotLock()`（交还仍然属于本实例的锁）。
- `src/runtime/lock-guard.ts`：心跳异常的判定与处置抽成独立模块，便于单测。
- 顺带修掉一个副作用：失锁后 proper-lockfile2 会把心跳停掉，原来的实现只是把 `botLock` 置空，
  锁目录会一直留在 `/tmp` 上；现在会显式交还或清理。

偏差与遗留：

- S3 未做，租约仍然依赖宿主事件循环不被长时间冻结；设备上的停顿根因也只是推断（见「设备侧根因调查」）。
- S3 的可行性结论（2026-12-03 评估，暂不落地）：
  - **原本设想的「心跳搬出事件循环」救不了这个故障**。观测到的停顿是整个 opencode 进程静默
    （服务端日志与插件日志同时无输出，停顿前收到的请求在停顿后才被应答，`http.span` 等于停顿长度），
    而设备上 Termux 持长期 wakelock、在 Doze 白名单内、`isFrozen=false` ⇒ 不是应用被 freezer 冻结，
    而是内存回收 / CPU 饥饿 / I/O 停顿一类。这类停顿下同进程的 worker 线程会一起被拖住，
    Android 上与应用同 UID 的子进程同样会被拖慢 ⇒ 没有进程内的机制能跨过这种停顿。
  - **有效形式是「存活判定回收」**：持有者文件记 `pid` + 进程启动时间（Linux 取 `/proc/<pid>/stat` 第 22 字段，
    顺带防 PID 复用），回收前校验——pid 在且启动时间一致 ⇒ 锁活着、不回收；pid 不在或启动时间变了 ⇒ 回收；
    拿不到存活信息（跨 PID 命名空间、旧版留下的锁、macOS/Windows）⇒ 回落时间窗口。
    冻结中的持有者因此保住锁，ECOMPROMISED 从源头消失；持有者真崩溃时立即被接管，不必等满过期窗口。
  - 落点：`src/bot-lock.ts`（回收判定；proper-lockfile2 保留做原子建目录与心跳，把它的 `stale` 调大、
    不让它自行回收）、`src/runtime/lock-guard.ts`（复核路径可简化）、测试与文档。
  - 代价：持有者「活着但卡死」时没人接管，需要一条很长的逃生门（例如 mtime 超 30 分钟仍无心跳才回收）；
    跨命名空间与旧锁回落时间窗口，接管会慢；设备上 `/proc` 的可读性还需再核。
- 面板改为进程级单例后，**同一进程内的多个 location 共享一个面板服务**，面板里的运行时数据取自持锁实例；
  非持锁 location 不再各自起一份面板。
- 放宽过期阈值到 300 秒的代价：持有者真的崩溃时，接管最多要等 300 秒。
