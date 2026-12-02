# 提交审计：ebaebb3..HEAD

> 状态：审计完成。范围内 7 个提交（按 location 注册 QQ 工具、进程内共享运行时、锁释放即时交接、
> NapCat 连接交棒），发现 2 个高危、4 个中危、6 个低危问题。
> 复现方式：高危 1 用真实模块（`runtimeChannel` + `createRuntimeShare`）实测复现，三个用例全部失败；
> 其余各条给出了可复现的代码路径与位置。
> 修复状态：12 条已全部处理，做法见下文「修复状态」表与各节的「已修」说明；
> 遗留风险见文末「遗留风险」一节。

审计范围：`ebaebb3` 之后的全部提交，直到 `bd2847a`。

| 提交      | 内容                                           | 规模             |
| --------- | ---------------------------------------------- | ---------------- |
| `8108380` | 发版 2.1.0                                     | 3 文件 +3/-3     |
| `e0f071e` | 记录 2.1.0 发布后的 npm 状态                   | 1 文件 +2/-2     |
| `5e3c9d7` | 在每个 location 注册 QQ 工具，运行时进程内共享 | 7 文件 +793/-341 |
| `e5298a0` | 文档：按 location 注册工具与剩余限制           | 2 文件 +68/-28   |
| `cfbe549` | 锁一释放就交棒给同进程实例                     | 6 文件 +173/-7   |
| `0d848c2` | 把 NapCat 连接交给下一任持有者                 | 5 文件 +357/-6   |
| `bd2847a` | 文档：运行时交接方案与实现结果                 | 4 文件 +230/-46  |

变更规模：19 个文件，+1593/-400。三条主线：

- **按 location 注册工具**（`5e3c9d7`）：新增 `src/runtime/local.ts`（+363）与 `src/runtime/share.ts`（+75），
  `src/index.ts` 拆出 366 行。
- **锁释放即时交接**（`cfbe549`）：`src/instance.ts` 加 `onLockReleased`/`notifyLockReleased`，
  `src/runtime/claim.ts` 的定时器加 `wake()`。
- **NapCat 连接交棒**（`0d848c2`）：新增 `src/runtime/napcat-owner.ts`（+108），
  `src/naplink/client.ts` 加 `clearSubscriptions()`。

验证基线（审计时 HEAD `bd2847a`，工作区干净）：

- `bun run typecheck`（`tsc --noEmit` + `tsc -p tests/web/tsconfig.json`）通过，无输出。
- `bun run lint`（`eslint .`）通过，无告警。
- `bunx vitest run` 61 个文件 / 1223 个用例全绿（4.79s）。

---

## 修复状态

| 编号   | 问题                                                         | 状态     | 做法                                                                           |
| ------ | ------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------ |
| 高危 1 | 一次注册失败永久毒化该 location 的本地服务                   | 已修复   | `applied` 只在注册成功后置位；注册链上补 `.catch`；`start()`/`stop()` 不再抛错 |
| 高危 2 | 注册中途失败泄漏已注册的 tools/hooks                         | 已修复   | 注册体拆出 `registerLocal()`；异常路径先 `cleanup.run(logger)` 再抛            |
| 中危 1 | 面板只在持锁实例起，用户手册仍写「首次启动就起面板」         | 已修复   | `panel.md` 与 `configuration.md` 补「需要持有机器级锁」                        |
| 中危 2 | 交接方案文档称「消息在 NapCat 侧排队，不会丢」               | 已修文档 | 风险表改成真实行为；`known-issues.md` 新增「交接瞬间的消息会丢」               |
| 中危 3 | 运行时先撤、连接后交，中间有「全进程没有 `qq_*` 工具」的空窗 | 已修复   | 进程里还有别的实例时不撤运行时；没人接手时 60 秒宽限期后兜底撤掉               |
| 中危 4 | 每个 location 各订阅一份全局事件，却共用一个 manager         | 已修复   | 事件订阅挪到 `src/runtime/events.ts`，只在持锁实例订阅一次                     |
| 低危 1 | `docs/guide/release.md` 的 npm 现状过期                      | 已修复   | 改成 npm 最新 `2.1.0`                                                          |
| 低危 2 | `docs/README.md` 标「（设计中）」，文档自身写「已实现」      | 已修复   | 索引改成「（已实现）」                                                         |
| 低危 3 | `publishHandover` 无条件追加到全局不分 location 的列表       | 已修复   | 同一 location 的在途状态按 location 分桶；运行时易主的仍在全局桶               |
| 低危 4 | `hasOtherLockWaiter` 把持锁者自己也算进「等锁」集合          | 已修复   | 改名 `hasOtherInstance`，语义改为「同一进程里还有别的实例」，注释同步          |
| 低危 5 | `canSend` 闭包捕获持有者的锁句柄，缺注释                     | 已修复   | `src/index.ts` 与 `src/runtime/local.ts` 补注释                                |
| 低危 6 | 新增的两个运行时模块没有覆盖失败路径                         | 已修复   | 补 5 条回归用例（注册失败三条 + location 分桶 + 交出去再接手）                 |

中危 2 只改了文档，实现侧没有动：交棒瞬间丢消息是 OneBot 事件流的固有行为，
彻底消掉要改交棒顺序（先交连接、新持有者接上后再摘旧订阅），涉及连接属主的生命周期，留待后续。

---

## 高危

### 高危 1：`createRuntimeShare` 的注册链被一次失败永久毒化，该 location 的工具再无恢复路径

**本范围引入**（`5e3c9d7`）。这是本批提交要修的那个症状本身（「模型说 `qq_send_message` 不在工具列表里」）
留下的唯一退路，也是唯一一条**没有任何恢复机制**的路径。

`src/runtime/share.ts:46-57`：

```ts
const apply = (runtime: T | undefined): Promise<void> => {
  chain = chain.then(async () => {
    if (applied === runtime) return
    applied = runtime // ← :49 先置位
    const dispose = disposeLocal
    disposeLocal = undefined
    await dispose?.()
    if (!runtime) return
    disposeLocal = await register(runtime) // ← :54 这里抛错就全完
  })
  return chain
}
```

两个问题叠在一起：

1. **`applied` 在 `register` 之前置位**（`:49`）。`register` 抛错后 `applied` 已经是这个运行时，
   下一次 `apply(同一个运行时)` 命中 `applied === runtime` 直接 return —— **不会重试**。
2. **链上没有 `.catch`**（`:47`）。`chain` 一旦 rejected，后面每一次 `chain.then(cb)` 的回调都不会执行
   （rejected promise 只会把错误继续往后传），**运行时换代也救不回来**。

`src/runtime/share.ts:60-65` 的 `start()` 里 `await apply(channel.current())` 同样在这条链上，
所以「启动时通道里已经有一份运行时、而注册失败」会直接让 `start()` 抛出。

实测（真实 `runtimeChannel` + 真实 `createRuntimeShare`，只把 `register` 换成计数假件）：

```
after failed publish, registered = []
errors = 1
after swap, registered = []        ← 期望 ["runtime-b"]
stop error = Error: boom           ← 期望 undefined
attempts = 1                       ← 期望 2
```

三个用例全部失败，对应三条独立症状：

| 现象                               | 期望            | 实际          |
| ---------------------------------- | --------------- | ------------- |
| 注册失败后发布新运行时，能否补注册 | `["runtime-b"]` | `[]`          |
| 注册失败后 `stop()`，会不会抛错    | 不抛            | `Error: boom` |
| 同一个运行时再发布一次，会不会重试 | 2 次            | 1 次          |

**影响**：

- 这个 location 从此再没有 `qq_*` 工具，而且**没有任何办法恢复**：换运行时不行、重启定时器不行、
  重新 publish 同一个运行时也不行。恢复只能靠卸载重载插件。
- `src/index.ts:357` 的 `await share.start()` **没有 try/catch**。而 `src/restartable.ts:30-44` 的
  `RestartableSetup.begin()` 不吞异常（`:32` 的 `await this.start()` 直接往外抛）→
  `setup()` 抛错 → **该 location 的插件加载直接失败**。也就是说，一个非持有者 location
  在「通道里已有运行时 + 注册失败」时会加载不起来。
- `share.stop()` 抛错这一条被 `Cleanup.run` 兜住了（`src/cleanup.ts` 每一步单独兜底），
  但兜底的只是「不让卸载中断」——**本地服务没有被注销**，工具表留在那里，与 H2 叠加。
- `src/index.ts:354` 的 `onError` 只在**订阅回调**那条路径上生效（`share.ts:62`）；
  `start()` 里的 `await apply(...)` 抛错走不到 `onError`，日志里连一条都没有。

**建议**：

1. `applied` 改成在 `register` 成功之后再置位（`disposeLocal = await register(runtime)` 之后写
   `applied = runtime`），失败时把 `applied` 复位，让同一个运行时还有机会重试。
2. 链上补 `.catch`：`chain = chain.then(...).catch((error) => { options.onError?.(error) })`，
   保证一次失败不会把后面所有 `apply` 一起废掉。
3. `register` 抛错时把已经拿到的 `disposeLocal` 交回（或者置回 `disposeLocal`），
   避免半套注册泄漏（见高危 2）。
4. `src/index.ts:357` 的 `await share.start()` 包一层 try/catch + 日志，不要让插件加载直接失败。
5. 补回归用例：注册失败 → 换运行时能补注册；注册失败 → `stop()` 不抛；注册失败 → 同一个运行时重试。

**已修**：`src/runtime/share.ts` 的 `apply()` 重写成三段式——先在链上跑注册（`chain.then(...)`），
注册成功后才写 `applied` 与 `appliedSet`，然后 `chain = run.catch(report)` 把异常从链上摘掉
（`report` 走 `options.onError`，并且自己也兜一层异常，不会把异常带进链里）。
失败时 `appliedSet` 保持 `false`，于是**同一个运行时下次还会重试**，
**换一个运行时也会补注册**——链不再是被毒死的。
`start()` 与 `stop()` 改成 `await apply(...).catch(() => {})`，插件加载不再因为一次注册失败而失败；
`onError` 现在在 `start()` 那条路径上也生效（有日志）。
`whenSettled()` 返回最近一次 `apply` 的原始 promise（可能 reject），调用方仍能判断成败。
回归用例见 `tests/runtime-share.test.ts`：「注册失败后换运行时能补注册」
「注册失败后撤下本地服务不抛错」「注册失败后同一个运行时还能重试」。

---

### 高危 2：`registerLocalServices` 中途抛错会泄漏已注册的 tools/hooks

**本范围引入**（`5e3c9d7`）。`src/runtime/local.ts:102-362`。

```ts
export async function registerLocalServices(...): Promise<() => Promise<void>> {
  const cleanup = new Cleanup()                                   // ← :131 局部变量

  const registration = await registerTools({...})                 // ← :133
  cleanup.add("注销工具", () => registration.dispose(), CleanupOrder.tools)

  const tuiCommands = await registerTuiCommands({...})             // ← :155
  cleanup.add("注销 TUI 命令", () => tuiCommands.dispose(), CleanupOrder.tui)

  const askGuard = await registerAskGuard({ ctx, logger, manager }) // ← :169
  const sendGuard = await registerSendGuard({ ctx, logger, manager })// ← :171
  const toolPolicy = await registerToolPolicy({...})                // ← :173
  cleanup.add("注销工具守卫", ...)

  await ctx.session.hook("context", ...)                            // ← :185
  await ctx.session.hook("experimental.idle", ...)                  // ← :307
  // ↑ :319-360 事件订阅循环

  return () => cleanup.run(logger)                                 // ← 唯一的出口
}
```

`cleanup` 是**函数内的局部变量**，注销函数是**唯一的出口**。注册链上任何一步抛错，
函数就不会返回，调用方（`src/index.ts:352`）拿不到注销函数——**前面已经注册成功的部分永远留在那里**。

按抛错位置分三种后果：

| 抛错位置                       | 已经注册、且再也注销不掉的                  |
| ------------------------------ | ------------------------------------------- |
| `registerTuiCommands`（:155）  | 工具表（`registerTools` 的全部 `qq_*`）     |
| `registerToolPolicy`（:173）   | 工具表 + TUI 命令                           |
| `ctx.session.hook`（:185/307） | 工具表 + TUI 命令 + 三个守卫 + 一个会话钩子 |

**影响**：

- 工具表留在该 location，而插件自己已经「以为」注册失败了 → **半套注册**：工具在，但守卫不在。
  `src/tools/policy-guard.ts` 的 `ctx.tool.hook("execute.before")` 是执行前的最后一道拦截，
  它没注册上 = 角色与聊天的工具收窄在**执行前**不再生效，只剩上下文钩子那一次。
- 与高危 1 叠加：注册失败 → 链被毒化 → 不再重试 → 半套注册永久留在那里，且无法撤销。
- `ctx.session.hook` 与 `ctx.event.subscribe` 是**进程级/宿主级**的注册，
  泄漏的不只是这个 location 的工具表。

**建议**：

1. `registerLocalServices` 内部改成「先建 `cleanup`，整体包 try/catch」：
   ```ts
   const cleanup = new Cleanup()
   try {
     ...注册...
   } catch (error) {
     await cleanup.run(logger)      // 已经注册的部分先撤掉
     throw error
   }
   return () => cleanup.run(logger)
   ```
2. 或者把 `cleanup` 提到参数里由调用方持有，异常路径也由调用方兜底。
3. 补回归用例：让 `registerTuiCommands` 抛错，断言工具表已经回到注册前的样子。

**已修**：`src/runtime/local.ts` 的注册体拆成私有函数 `registerLocal(ctx, config, logger, runtime, cleanup)`，
`cleanup` 由外层创建并传进去；`registerLocalServices()` 现在是：

```ts
const cleanup = new Cleanup()
try {
  await registerLocal(ctx, config, logger, runtime, cleanup)
} catch (error) {
  // 注册中途失败：已经注册成功的部分先撤掉，不能留在这一侧。
  await cleanup.run(logger)
  throw error
}
return () => cleanup.run(logger)
```

异常路径先把已注册的工具、TUI 命令、守卫与会话钩子撤掉再抛，不再留半套注册。

---

## 中危

### 中危 1：状态面板只在持锁实例里起，用户手册仍写「首次启动就会起面板」

**本范围引入**（`0d848c2`）。

`git show 5e3c9d7 -- src/index.ts` 之前，`panel.start()` 是在 `claimInstance(...)` 之后**无条件**调用的；
`0d848c2` 把它移进了 `RuntimeStart.setup()` 内部（`src/index.ts:692`）：

```ts
// 状态面板跟着运行时走：只有持有者对外服务面板。
await panel.start().catch((error: unknown) => {
  logger.error("启动状态面板失败", error)
})
```

`setup()` 只在**抢到机器级锁**的实例里跑（`src/index.ts:1002-1004`：`if (claimed) await setupRuntime()`）。
于是**同一台机器上的第二个 opencode 进程不再有面板**——而第二个进程恰恰是最需要看面板排查
「为什么没有 qq 工具」的那一个。

文档只记了一半：

- `docs/reference/known-issues.md:54`：「状态面板只被持锁进程监听（默认 7391），另一个进程起不来面板。」
  —— 这句是对的。
- `docs/guide/panel.md:281`：「首次启动会在 `config.json` 里写入 `panel.token`，并在 `127.0.0.1:7391`
  起一个只监听本机的面板服务。」—— **没提要持锁**，与实现不符。
- `docs/guide/configuration.md:94`：同一句「面板默认开启：首次启动会在 `config.json` 里写入 `panel.token`，
  并在 `127.0.0.1:7391` 起一个只监听本机的面板服务。」—— 同样没提。

**影响**：用户手册承诺的面板可用性在「本机跑着两个 opencode」的常见场景下不成立，
而排查手册（known-issues）里又把它写成「限制」而不是「预期行为」。用户会在两个地方得到相反的结论。

**建议**：

1. `docs/guide/panel.md` 与 `docs/guide/configuration.md` 里那两句补上「需要持有机器级锁；
   另一个进程起不来面板」。
2. 或者换个实现：面板跟锁解耦，谁都能起（面板本身是本机只读 + 令牌鉴权，不消费 QQ 消息）。
   这一点需要维护者裁定。

**已修（只改文档）**：`docs/guide/panel.md` 与 `docs/guide/configuration.md` 里那两句后面补上
「面板跟着运行时走，只有**持有机器级锁**的实例才会起：同一台机器上跑着第二个 opencode 进程时，
那个进程没有面板」，并链到 `docs/reference/known-issues.md`。
「让面板脱离锁」属于行为变更，本轮没动实现，仍是需要维护者裁定的可选项。

---

### 中危 2：交接方案文档里「消息不会丢」的缓解措施与实现相反

**本范围引入**（`bd2847a`）。`docs/reviews/runtime-handover-plan.md:148-155` 的风险表：

| 风险                     | 缓解                                   |
| ------------------------ | -------------------------------------- |
| 交接瞬间消息短暂无人消费 | 连接未断，消息在 NapCat 侧排队，不会丢 |

实现不是这样。`src/index.ts:263-280` 的「断开 NapCat」清理步骤：

```ts
if (hasOtherLockWaiter(waiterToken)) {
  client.clearSubscriptions() // ← :271 摘掉消息监听
  owner.release() // ← :272 连接转交
  return
}
```

`src/naplink/client.ts:308` 的 `clearSubscriptions()` 做的正是 `this.subscriptions.splice(0)` +
`this.link.off(event, handler)`——**订阅被摘掉，但连接还在**。

在这个窗口里：

- 旧持有者已经摘掉消息监听 → 收不到事件；
- 新持有者还没 `adopt` 这条连接（`src/index.ts:439-445` 在 `setup()` 里，`setup()` 要等拿到锁之后才跑）
  → 也没有人在听。

也就是说，**这段时间推给 NapCat 的消息没有任何消费者**。OneBot 的事件不是队列：NapCat 收到
QQ 消息后往 WebSocket 写事件帧，帧写出去就没人消费了；不会「留在 NapCat 侧排队等下一次连接」。
只有 NapCat 端的发送队列（HTTP 响应）会等，但那不是消息事件。

**影响**：交接瞬间（锁释放 → 新持有者搭好运行时并接管连接）到达的群消息会**直接丢失**，
用户看不到任何提示，也没有任何补偿重试。

**建议**：

1. 改文档：`docs/reviews/runtime-handover-plan.md` 的风险表那一格改成
   「交接瞬间到达的消息会丢失（旧持有者已摘订阅、新持有者尚未接管）」。
2. 改实现（更彻底）：新持有者 `adopt` 之前**不要**摘旧持有者的订阅，
   而是等新持有者接管后再摘；或者交棒时把「摘订阅」与「交连接」拆成两步，
   顺序是「先交连接 → 新持有者接上并注册自己的订阅 → 旧持有者摘订阅」。
3. 补一条用例覆盖「交棒窗口内到达的消息」。

**已修（只改文档）**：`docs/reviews/runtime-handover-plan.md` 的风险表那一格改成
「**会丢**：旧持有者已摘订阅、新持有者尚未接管，OneBot 事件不在 NapCat 侧排队」；
`docs/reference/known-issues.md` 新增小节「交接瞬间的消息会丢」，
写清旧持有者交出前先 `clearSubscriptions()`、新持有者接手后才重新订阅、
这段窗口里到达的消息直接丢，跨进程换手的窗口更长。
实现侧没有动——彻底消掉要改交棒顺序（先交连接、新持有者接上并注册自己的订阅之后，
旧持有者才摘订阅），涉及连接属主的生命周期与孤儿定时器，留待后续。

---

### 中危 3：运行时先撤、连接后交，中间存在一段「全进程没有 `qq_*` 工具」的空窗

**本范围引入**（`5e3c9d7` + `cfbe549`）。

`src/cleanup.ts` 的 `CleanupOrder`：`runtime` 是 38，`napcat` 是 120，`lock` 是 130。清理按顺序跑，
所以旧持有者卸载时：

1. `runtime`(38) → `channel.clear(runtime)`（`src/index.ts:690`）→ 通道给**所有订阅者**推 `undefined`
   （`src/instance.ts:174-179`）→ 每个 location 的 `share` 收到 `undefined` → `apply(undefined)`
   → **本地服务被注销，`qq_*` 工具从所有 location 消失**。
2. `napcat`(120) → 连接交出去。
3. `lock`(130) → 机器级锁释放。

新持有者要等锁空出来才开始 `setupRuntime()`（`src/index.ts:980-983`），
而 `setup()` 里从「接管连接」到「发布运行时」之间还有一大段工作：
接管连接（`src/index.ts:439-445`）→ 建 `SessionManager`（`:522`）→ `manager.load()`（`:558`）
→ 灵魂、媒体、策略、收藏、限流器等一堆初始化 → **最后才 `channel.publish(runtime)`**（`:688`），
订阅者收到运行时后才重新注册工具。

所以从旧持有者清运行时，到新持有者发布运行时并完成注册，中间有一段**所有 location 都没有
`qq_*` 工具**的时间。这段时间的量级 = 旧持有者的 teardown + 新持有者的 setup（要连 NapCat），
**秒级**。

这与本批提交的目标直接冲突：整批提交就是为了让「每个 location 都有 `qq_*` 工具」，
结果换代时反而给出一个「一个都没有」的窗口。

**影响**：

- 换代窗口内，QQ 会话发来的消息 → 模型侧看不到 `qq_*` 工具 → 无法回复，或模型自己编一个工具名。
- 同进程内 location 之间的工具可见性是**一起**掉的（共享通道），所以不是「某个 location 缺工具」，
  是「全都没有」。

**建议**：

1. 调整清理顺序：把「撤销共享运行时」（`CleanupOrder.runtime`）挪到 `napcat` 之后，
   让旧运行时在连接交出去、新持有者接手之后才撤。
2. 或者：新持有者接管时**不先 clear**，改成「先 publish 新运行时 → 再 clear 旧运行时」，
   通道侧也允许短暂存在两份运行时（按代次区分）。
3. 补一条集成用例：换代期间任意时刻查询工具表，不应出现空表。

**已修**：没有调整 `CleanupOrder`（`runtime` 仍在 `napcat` 之前），
而是改「撤销共享运行时」这一步的判断：进程里**还有别的实例**时**不撤**运行时。

```ts
cleanup.add(
  "撤销共享运行时",
  () => {
    // 进程里还有别的实例：运行时先留着。撤掉它会让所有 location 的
    // 工具凭空消失，下一任持有者接手前谁都没有 qq_* 工具。
    if (hasOtherInstance(instanceToken)) {
      runtimeHandedOver = true
      clearHandedOverRuntime = () => channel.clear(runtime)
      return
    }
    channel.clear(runtime)
  },
  CleanupOrder.runtime,
)
```

运行时留在通道上，其它 location 已注册的 `qq_*` 工具不会凭空消失；
下一任持有者 `channel.publish(新运行时)` 之后，各 location 自动换注册
（`apply(新运行时)` 先撤旧注册再注册新的）。
没人接手时不能一直挂着陈旧的运行时，所以在「释放机器人连接锁」那一步起一个
`RUNTIME_HANDOVER_GRACE_MS = 60_000` 的宽限期定时器，到点再撤；
`channel.clear(runtime)` 自带 `state.runtime !== runtime` 的守卫，
届时通道里若已是新运行时，这一步是空操作。

**遗留**：交接窗口内工具还在，但 `canSend()` 为 false（机器锁已释放、新持有者尚未拿到），
所以发送会被明确拒绝，而不是「工具不存在」——这是诚实的结果。
窗口期从「秒级没有任何工具」变成「秒级能看见工具但发不出去」。

---

### 中危 4：每个 location 各订阅一份全局上游事件，却共用同一个会话管理器

**本范围引入**（`5e3c9d7`）。`src/runtime/local.ts:319-360`：

```ts
const idleAbort = new AbortController()
cleanup.add("中断事件订阅", () => idleAbort.abort(), CleanupOrder.events)
void (async () => {
  while (!idleAbort.signal.aborted) {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.status", "session.execution.succeeded", ...],
        signal: idleAbort.signal,
      })) {
        ...
        if (event.type === "session.status") await manager.flushBuffered(sessionID)
        else if (...succeeded) await manager.flushBuffered(sessionID)
        else await manager.handleExecutionEnd(sessionID, event.type, detail)
      }
    } catch (error) { ... }
  }
})()
```

这段代码在 `registerLocalServices` 里，而 `registerLocalServices` 是**每个 location 各调一次**的
（`src/index.ts:352`）。上游 `ctx.event.subscribe` 的 `SubscribeOptions` 只有 `types` 与 `signal`，
**没有 location 过滤**（`node_modules/@opencode/plugin/dist/promise/event.d.ts`）——
它是 OpenCode 客户端的**全局事件流**。

于是 N 个 location = **N 条全局 SSE 连接**，同一份上游事件被消费 N 次，
而 N 次都打到**同一个** `manager` 上（运行时快照里 `manager` 只有一份，`src/index.ts:674`）。

**影响**：

- 连接数与事件量都按 location 数线性放大。`docs/reference/known-issues.md` 描述的场景是
  「一个 opencode 进程加载多个项目目录」——location 数就是项目目录数。
- 重复投递目前**是靠巧合挡住的**，不是显式设计：
  - `manager.flushBuffered` → `drain`/`deliver` 有 `awaitingSend` 互斥
    （`src/session/manager.ts:1755`/`1765`）；
  - `manager.handleExecutionEnd` 有目标互斥（`targetMutex`）；
  - `manager.handleIdle` 里的 `idleIsStale`（`:1732`）按上游 `time.idle < lastDispatchAt` 判定陈旧。
    这三处一旦有任何一处被放宽（或者上游事件的 `time.idle` 语义变化），就会变成**重复补发、重复投递**。
- `handleExecutionEnd` 被调 N 次，其中 N-1 次是多余的副作用调用；`endTurn`（`:1437`）会清
  `state.current` / `awaitingSend` / `replyAllowed`，重复调用本身幂等，但依赖的是「幂等」而不是「只调一次」。

**建议**：

1. 事件订阅从 `registerLocalServices` 里挪出来，**只在持锁实例（运行时的属主）里订阅一次**，
   事件再由它转发给共享的 `manager`。
2. 或者在 manager 里加一道「同一 `sessionID` 的事件只处理一次」的显式去重（按事件 id / 时间戳），
   不依赖 `idleIsStale` 之类的间接判定。

**已修**：走了建议 1。上游事件订阅从 `src/runtime/local.ts` 里整段挪到新文件
`src/runtime/events.ts`，导出 `subscribeSessionEvents(ctx, manager, logger)`；
`registerLocalServices` 不再订阅任何事件。
订阅改由持锁的实例在 `src/index.ts` 的 `setup()` 里启动一次
（`manager` 建好、`restoreInflight()` 之后），并登记清理步骤
`cleanup.add("停止会话事件订阅", () => stopEvents(), CleanupOrder.events)`。
`context` 与 `experimental.idle` 这两个 `ctx.session.hook` 仍按 location 各注册一份——
它们是按会话触发的钩子，与全局事件流不是一回事。

---

## 低危

### 低危 1：`docs/guide/release.md` 的 npm 现状过期

**本范围引入**（`e0f071e`）。`docs/guide/release.md:26-27`：

```
- npm 最新：`2.0.2`（`@cmach_socket/opencode-qq-bot`），`latest` 指向 `2.0.2`；`2.1.0`（2026-12-02）
  已由 CI 暂存，走 2FA 批准流程，批准后才算上线。
```

实际（`npm view @cmach_socket/opencode-qq-bot dist-tags versions --json`）：

```
latest = 2.1.0
versions 包含 2.1.0
```

`package.json` 的 `version` 也是 `2.1.0`。`e0f071e` 把上一版的「2.0.1 → 2.0.2 待批准」改成了
「2.0.2 → 2.1.0 待批准」，但后续批准完成后没有再回头改。

**建议**：把这一节改成与 npm 现状一致（「npm 最新：`2.1.0`」）。

**已修**：`docs/guide/release.md` 的「## 版本现状」第一条改成
「npm 最新：`2.1.0`（`@cmach_socket/opencode-qq-bot`），`latest` 指向 `2.1.0`（2026-12-02 已上线）。」

### 低危 2：`docs/README.md` 把交接方案标成「（设计中）」，文档自身写「状态：已实现」

**本范围引入**（`bd2847a`）。`docs/README.md:39`：

```
| [运行时交接方案 (b′)](reviews/runtime-handover-plan.md) | …（设计中） |
```

而 `docs/reviews/runtime-handover-plan.md:3`：「状态：**已实现**。」

同一个提交里的两处状态互相矛盾。**建议**：把索引里的「（设计中）」改成「（已实现）」。

**已修**：`docs/README.md` 的索引行改成「（已实现）」。

### 低危 3：`publishHandover` 无条件追加到全局列表，且列表不分 location

**本范围引入**（`cfbe549`）。`src/instance.ts:119-123`：

```ts
export function publishHandover(states: readonly HandoverState[]): void {
  if (states.length === 0) return
  const state = host()
  state.handover = [...(state.handover ?? []), ...states] // ← 无条件追加
}
```

对比同文件 `:149-156` 的 `lease.handover(states)`：它先判断「同 location 是否已被别人接管」，
没人接手就**不写**（注释：「正常卸载没有接手方，留着也没用」）。`publishHandover` 没有这层判断。

两处后果：

1. **跨 location 串味**：在途状态是全局一份（`state.handover`，不分 location），
   而 `takeHandover()`（`:106-111`）也是全局取走。**A location 的在途状态可能被 B location 的
   新持有者取走**，并被 `manager.adoptHandover()`（`src/index.ts:563`）按错的聊天归属装回去。
2. **残留**：没人接手时状态一直留着，直到下一次 `takeHandover()` 把它清掉。
   泄漏量有限（正常路径会被下一次取走清空），但配合第 1 点就是「取错」。

**建议**：给 `publishHandover` 加 location 参数，在途状态按 location 分桶；
`takeHandover(location)` 只取自己那份。

**已修**：在途状态分成两个桶。同一 location 被接管时留下的状态写进
`state.locationHandover` 里该 location 自己的桶（`lease.handover(states)` 改成写这个桶）；
运行时易主时留下的状态仍走 `publishHandover(states)` 写全局桶——
下一任持有者可能在别的 location，那条路径必须跨 location。
`takeHandover(location)` 取走全局桶 + 自己 location 的桶，其余 location 的桶不动。
调用处改成 `takeHandover(ctx.location.directory)`。
用例见 `tests/instance.test.ts`：「同一 location 的在途状态不会被别的 location 取走」。

### 低危 4：`hasOtherLockWaiter` 把持锁者自己也算进「等锁」集合

**本范围引入**（`0d848c2`）。`src/instance.ts:233-248`：

```ts
export function registerLockWaiter(token: object): () => void {
  const state = host()
  state.waiters.add(token)
  return () => {
    state.waiters.delete(token)
  }
}

/** 除自己之外还有没有别的实例在等锁。 */
export function hasOtherLockWaiter(token: object): boolean {
  const state = host()
  for (const waiter of state.waiters) {
    if (waiter !== token) return true
  }
  return false
}
```

`hasOtherLockWaiter` 的语义本身是对的（「**除自己之外**」），但**每个实例启动时都登记自己**
（`src/index.ts:256-258`，持锁者也登记）：

```ts
const waiterToken = {}
const unregisterWaiter = registerLockWaiter(waiterToken)
```

结果：进程内只要有 **≥2 个实例**，`hasOtherLockWaiter` 对任何实例都恒为 `true`
（哪怕另一个实例根本不是在等锁，而是另一个 location 的持有者）。
于是在 `src/index.ts:270` 的清理分支里，连接**一律**走「交出去 + 起 60 秒孤儿定时器」，
而不是「直接关掉」。这跟「等锁登记」的命名对不上。

**影响**：多 location 的正常场景下，连接被交出去而不是立刻关闭，多留一个 60 秒的孤儿定时器窗口；
连接实际上仍会被下一任持有者 `adopt`，功能上没错，但语义与注释不符，也和 `known-issues` 里
「另一进程起不来面板 / 不消费消息」的实际形态对不上。

**建议**：

1. 登记时区分身份：只有**没拿到锁**的实例才算「等锁者」（`registerLockWaiter` 挪到 `claimBot()` 之后
   且仅在 `claimed === false` 时登记）。
2. 或者把 `hasOtherLockWaiter` 改名成 `hasOtherInstance`，并在注释里写清「同进程里还有别的实例」。

**已修**：走了建议 2。`registerLockWaiter()` 改名 `registerInstance()`，
`hasOtherLockWaiter()` 改名 `hasOtherInstance()`，注册集合 `state.waiters` 改名 `state.instances`；
注释改成「登记一个活着的实例」「除自己之外，同一进程里还有没有别的实例」——
名字与实际语义对齐（这个集合里确实包含持锁者）。
`src/index.ts` 的调用处跟着改名，清理步骤名从「注销等锁登记」改成「注销实例登记」，
`docs/reference/known-issues.md` 的「相关代码位置」同步。
行为不变（进程内 ≥2 个实例时连接照旧交出去），变的只是说法与注释。

### 低危 5：`canSend` 闭包捕获的是持有者的锁句柄

**本范围引入**（`5e3c9d7`）。`src/index.ts:684`：

```ts
canSend: () => botLock?.isHeld() ?? false,
```

运行时快照（含 `canSend`）会被别的 location 复用，所以**别的 location 的 `qq_*` 工具读到的
是持有者的锁状态**。这在语义上是对的（机器锁是全机器一把），换代时闭包也随之换代——
设计正确，但「工具的发送闸门依赖另一个 location 的闭包」这件事没有任何注释说明，
读代码的人很容易以为 `botLock` 是当前实例的。

对比 `5e3c9d7` 之前的老代码是 `canSend: () => botLock !== undefined`，
现在改成 `botLock?.isHeld() ?? false`（锁失效后立刻拒发），这一处是**改好了**。

**建议**：在 `src/index.ts:683-684` 的注释里点明「这个闭包来自持有者：其它 location 的工具
读的是持有者的机器锁状态」，并在 `src/runtime/local.ts` 的 `canSend` 字段注释里补一句。

**已修**：两处注释都补上了。`src/index.ts` 的运行时快照里写明
「这个闭包来自持有者：其它 location 的工具读到的也是持有者的锁状态，机器锁全机器一把，这样才是对的」；
`src/runtime/local.ts` 的 `QQBotRuntime.canSend` 字段注释同样点明这一点。

### 低危 6：新增的两个运行时模块没有覆盖失败路径

**本范围引入**（`5e3c9d7` / `0d848c2`）。

- `tests/runtime-share.test.ts`（+128）只测了正常路径：订阅、换代、注销。
  **没有测 `register` 抛错**——而那正是高危 1。
- `tests/runtime-napcat-owner.test.ts`（+133）覆盖了属主的交接与孤儿定时器，
  但没有覆盖「交出去之后没人接手」的完整链路。
- `docs/reviews/runtime-handover-plan.md:143-144` 自己也写了：「未覆盖：两个 location 之间换手的
  集成用例（需要完整的插件宿主，成本高）」。

**建议**：补三条用例（注册失败后换运行时能补注册 / 注册失败后 `stop()` 不抛 /
注册失败后同一个运行时能重试），这三条正好把高危 1 钉死。

**已修**：补了 5 条用例。

- `tests/runtime-share.test.ts`：「注册失败后换运行时能补注册」「注册失败后撤下本地服务不抛错」
  「注册失败后同一个运行时还能重试」——这三条把高危 1 钉死。
- `tests/instance.test.ts`：「同一 location 的在途状态不会被别的 location 取走」——钉住低危 3。
- `tests/runtime-napcat-owner.test.ts`：「交出去再接手之后消息仍然能收到」——
  真实 `QQClient` 走一遍「交出去 → 摘订阅 → 重新接手 → 重新订阅 → 收到消息」。

两个 location 之间换手的集成用例后来也补上了：`tests/runtime-handover.test.ts`
用真的插件入口（`src/index.ts` 的 setup）起两个 location 的实例，
把「全程只有一条连接」「换手不重连」「换手期间工具不消失」「最后一个实例卸载后连接被关掉」
这几条钉死；`docs/reviews/runtime-handover-plan.md` 里的同一句同步改成已覆盖。

---

## 核对通过的部分

- **按 location 注册工具的权限面没有被放宽**（`5e3c9d7`）：
  `src/tools/qq.ts` 的 `prepareSend`/`prepareQuery` 都要求
  `manager.targetForSession(sessionID)` 能查到目标，否则返回「error: 当前会话没有绑定 QQ 群聊或私聊」；
  `checkSendable` 额外要求 `canSend()`。`src/tools/policy-guard.ts` 的
  `ctx.tool.hook("execute.before")` 里 `if (!target) return`——非 QQ 会话不受策略约束，
  但工具自身会拒绝。**在每个 location 注册工具表，没有让非 QQ 会话拿到 QQ 能力。**
- **上下文钩子对非 QQ 会话的处理是保守的**（`src/runtime/local.ts:185-209`）：
  只有表情标注会话与日记生成会话被特殊对待（摘掉全部工具），其余非 QQ 会话保持原样。
- **`manager` 绑定持有者 ctx 的影响有限**：`ctx.session.create({ location })` 建出来的
  QQ 会话落在 `<home>/chats/<kind>-<id>`（`src/session/manager.ts:509` 的 `locationFor`），
  不是插件 location；`ctx.session.get/list/prompt/...` 与 `ctx.storage.*` 都是全局 API。
- **`clearSubscriptions()` 的摘除范围是精确的**（`src/naplink/client.ts:308`）：
  只摘自己订阅的三类事件（`message.group.normal` / `message.private` / `notice`），
  SDK 自己的连接监听不动——交棒后新持有者重新订阅即可复用同一条连接。
- **锁释放通知不会误触发**（`cfbe549`）：`src/runtime/claim.ts` 的 `startClaimTimer` 有 `running`
  标志防重入，`attempt()` 先查 `shouldTry()`；`src/index.ts:978` 的条件是
  `botLock === undefined && Date.now() >= retryNotBefore`，锁还在手时不会抢。
- **同进程接管的槽位判断是对的**（`src/instance.ts:145-148`）：`superseded()` 比的是
  「同 location 是否已有别的实例」，不是「同进程是否有别的实例」——别的 location 的实例不会
  误判成接管。
- **`runtimeChannel.clear()` 只清自己发布的那份**（`src/instance.ts:174-176`）：
  新的持有者已经换人时，旧持有者的清理不会把新运行时撤掉。
- **`adopt()` 的陈旧连接处理是对的**（`src/runtime/napcat-owner.ts`）：
  `pending !== c` 时关掉 pending，`held !== c` 时关掉 held，然后 `held = c`；
  `release()` 把 held 挪到 pending 并起 60 秒孤儿定时器，没人接手就关——不会泄漏连接。
- **文档没有留下口径分裂**（`e5298a0`）：`docs/reference/security-baseline.md` 的不变量 10
  改成了「同一台机器只有一条 NapCat 连接：机器级锁 + 进程内共享运行时；工具与钩子按 location
  各注册一份，同一 location 重载时进程内接管」，并把 `tests/runtime-share.test.ts` 补进测试列——
  与实现一致。`docs/reference/known-issues.md:48-49` 也如实记了「跨进程共享运行时未实现」。
- **发版提交本身是干净的**（`8108380`）：`package.json` 的 `version` 改成 `2.1.0`，
  `CHANGELOG.md` 与 `docs/guide/release.md` 同步；版本号与 `latest` tag 策略（`v<version>`，
  与 `package.json` 严格一致）对得上。

---

## 建议修复顺序

1. **高危 1**：修 `src/runtime/share.ts` 的 `apply()`——`applied` 在 `register` 成功后再置位、
   链上补 `.catch`、失败时交回 `disposeLocal`；`src/index.ts:357` 的 `await share.start()` 包 try/catch。
   补三条回归用例（换运行时能补注册 / `stop()` 不抛 / 同一运行时能重试）。
2. **高危 2**：`src/runtime/local.ts` 的 `registerLocalServices` 整体包 try/catch，
   异常路径先 `cleanup.run(logger)` 再抛。
3. **中危 3**：调整 `CleanupOrder`（运行时撤销挪到连接交出之后）或改成「先 publish 新运行时、
   再 clear 旧运行时」，消掉「全进程没有 `qq_*` 工具」的空窗。
4. **中危 2**：`docs/reviews/runtime-handover-plan.md` 的风险表改掉「消息不会丢」；
   最好同时改实现（交棒时不要先摘订阅）。
5. **中危 4**：事件订阅从「每 location 一份」改成「每进程一份」，或加显式去重。
6. **中危 1**：`docs/guide/panel.md` 与 `docs/guide/configuration.md` 补上「需要持锁」；
   是否让面板脱离锁由维护者裁定。
7. **低危 3**：`publishHandover` 按 location 分桶。
8. **低危 4**：`registerLockWaiter` 只登记真正在等锁的实例（或改名 + 改注释）。
9. **低危 1 / 2**：`docs/guide/release.md` 的 npm 现状改成 `2.1.0`；
   `docs/README.md:39` 的「（设计中）」改成「（已实现）」。
10. **低危 5 / 6**：补 `canSend` 的注释；补上低危 6 里列的三条用例。
11. 修完后把这份文档的「修复状态」表填上，并按仓库约定补 `CHANGELOG.md`。

以上 11 步已全部执行，结果见开头「修复状态」表、各节的「已修」说明与 `CHANGELOG.md`。

---

## 遗留风险

- **交接瞬间到达的消息仍然会丢**（中危 2）：本轮只改了文档。OneBot 的事件不是队列，
  旧持有者摘掉订阅、新持有者接管之前的消息没有任何消费者。
  彻底消掉要改交棒顺序，涉及连接属主的生命周期与孤儿定时器，留待后续。
- **交接窗口内工具可见但发不出去**（中危 3）：窗口期从「秒级没有任何 `qq_*` 工具」
  变成「秒级能看见工具但 `canSend()` 为 false，发送被明确拒绝」。
  这是诚实的状态，但用户仍会看到一轮失败的回复。
- **面板仍只在持锁实例里起**（中危 1）：用户手册已与实现对齐，
  但「让面板脱离锁」这个可选项还没做。
- **跨进程共享运行时仍未实现**：`known-issues.md` 记着这条，本轮没有触及。
  在途状态与攒着的消息可以跨进程交接了（写进共享存储的 `handover` 键），
  共享运行时（连接、工具表、钩子）仍然不行。
- **两个 location 之间换手的集成用例**：已补在 `tests/runtime-handover.test.ts`：
  真的插件入口起两个 location 的实例，断言全程只有一条 NapCat 连接、换手不重连、
  换手期间另一个 location 的工具不消失、最后一个实例卸载后连接被关掉，
  以及持锁者有在途轮次时接手方把这一轮接过去（不另起会话、不重投，上下文钩子仍按
  在途轮次注入唤醒提示）。
- **跨进程换手的集成用例**：同文件里补了三条，删掉进程内注册表当作换了一个进程：
  攒着的消息交给新进程、在途轮次由新进程接手（只靠交接记录本身）、
  上游已空闲时丢弃已经结束的那一轮。
