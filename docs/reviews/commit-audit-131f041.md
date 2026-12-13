# 提交审计：131f041..HEAD

> 状态：审计完成。覆盖 `131f041` 之后的 **13 个提交**；发现 **0 高危、3 中危、11 低危**。全部结论在 HEAD `52cba7b`、工作区干净时复现。审计本身只读代码、未改动任何代码；维护者裁定「全部修复」后的处理结果见文末「修复状态」。

审计范围：`131f0416cb08d784f5ec721059d866799c1d0ee2`（下称 131f041，即上一轮 2928969 审计的修复提交）之后直到 `52cba7b`。`docs/reviews/` 下的历史文档按惯例只读，不参与“陈旧引用”判定。

## 提交表

| 提交      | 内容                                                                       | 规模             |
| --------- | -------------------------------------------------------------------------- | ---------------- |
| `bbdd8fa` | test(startup): snapshot the initialize cleanup chain                       | 4 文件 +557/-220 |
| `4336694` | fix(ci): ignore the new node-tar advisory in the audit gate                | 3 文件 +8/-4     |
| `b1018a8` | chore: release 2.5.0                                                       | 3 文件 +23/-5    |
| `9ca289a` | fix(panel): keep the panel served by the restarted generation              | 8 文件 +624/-34  |
| `845aa35` | feat(napcat): reconnect with jittered exponential backoff                  | 4 文件 +435/-26  |
| `d73ec07` | feat(proactive): skip proactive speaking while NapCat is disconnected      | 4 文件 +169/-1   |
| `1eb51d3` | feat(proactive): check proactive turns right after the connection recovers | 5 文件 +172/-36  |
| `f416353` | feat(panel): show the NapCat connection state and the next retry time      | 11 文件 +155/-4  |
| `38d7b39` | chore: release 2.6.0                                                       | 3 文件 +22/-5    |
| `9ad2c3a` | fix(ci): ignore the new node-tar advisories in the audit gate              | 3 文件 +13/-5    |
| `e4a457b` | feat(session): resume a turn after an unexpected interrupt                 | 22 文件 +573/-37 |
| `349b9cd` | fix(lock): keep the chat and the panel alive when a lock heartbeat fails   | 5 文件 +399/-53  |
| `1afdbb2` | fix(session): stop delivering the same QQ message twice                    | 8 文件 +287/-14  |
| `52cba7b` | fix(session): stop dispatching a chat that belongs to another instance     | 6 文件 +94/-4    |

## 变更规模

`git diff --stat 131f0416..HEAD`：**52 个文件，+3495/-412**。主线：

1. **面板服务锁跨代交接**（`9ca289a`）：`src/runtime/service-lock.ts` 新增 `adopt`/`handOver`/`releaseLock`，`src/index.ts` 拆出 `initializer.initialize`/`run`，重启时上一代把锁交给下一代而不是放掉。
2. **NapCat 退避重连与连接状态**（`845aa35`、`d73ec07`、`1eb51d3`、`f416353`）：新增 `src/naplink/backoff.ts`（抖动指数退避），客户端自建重连阶梯并关闭 SDK 自带重连；主动说话在断线时跳过、恢复后补跑一次；面板显示连接状态与下次重连时刻。
3. **意外中断后自动续跑**（`e4a457b`）：新配置 `resume.enabled`/`resume.maxAttempts`，新增 `src/session/manager/resume.ts`，交接与启动恢复都保留“模型没答完的一轮”并补一条续跑指令。
4. **锁心跳误报不再丢聊天与面板**（`349b9cd`）：`LOCK_STALE_MS` 300s → 600s，误报时交还并重新认领锁（`src/runtime/lock-guard.ts`、`chat-ownership.ts`、`service-lock.ts`）。
5. **重复投递与归属闸门**（`1afdbb2`、`52cba7b`）：空正文轮次不投；交接与投递都记住已收消息；聊天归别人后本地不再投递。
6. **发版与 CI**（`b1018a8`、`38d7b39`、`4336694`、`9ad2c3a`）：2.5.0、2.6.0 两次发版；`audit:prod` 逐条豁免 3 条新增的 node-tar 通告。

## 验证基线（审计时 HEAD `52cba7b`，工作区干净）

| 检查           | 命令                                                 | 结果                                                                                                      |
| -------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 类型检查       | `bun run typecheck`                                  | exit 0                                                                                                    |
| 静态检查       | `bun run lint`                                       | exit 0                                                                                                    |
| 单元/集成测试  | `bunx vitest run`                                    | **78 文件 / 1382 用例全绿**（11.55s）                                                                     |
| 生产依赖审计   | `bun run audit:prod`                                 | `No vulnerabilities found`（280 包，21 个已知忽略）                                                       |
| 体积护栏       | `eslint.config.js:39-42`                             | 文件 500 行、函数 150 行；本范围最长 `src/session/manager/delivery.ts` 物理 531 行（计入 395 行，未破线） |
| 测试完整性     | `git diff --diff-filter=DR 131f0416..HEAD -- tests/` | 空：无删除/改名测试；无新增 `.skip/.only/.todo`                                                           |
| 执行中的重定向 | `git diff 131f0416..HEAD -- src/`                    | 无新增 `TODO`/`FIXME`/`XXX`/`HACK`                                                                        |

## 上游核对

- `git tag`：`v2.5.0` → `b1018a8`（release 提交本身）、`v2.6.0` → `38d7b39`（release 提交本身）。**两个 tag 都指向各自的 release 提交**，与上一轮“tag 指向非 release 提交”的问题不同，这一项核对通过。
- `npm view @cmach_socket/opencode-qq-bot version` → `2.6.0`；`npm view …@2.6.0 gitHead` → `38d7b392082caab984bca2c7fd377b63ed18b042`，与 `v2.6.0` 一致，已发布产物包含 2.6.0 段的全部内容。
- `package.json` 本范围只改了 `version`（2.4.0 → 2.6.0）与 `audit:prod` 的豁免名单；`bun.lock` 未变，依赖没有动过。
- `git diff 38d7b39..HEAD -- CHANGELOG.md docs/` 只有 4 个文件、+42/-8：CHANGELOG 的 `[Unreleased]` 段只新增了一条 CI tar 通告，`docs/guide/configuration.md` +25（续跑配置）、`docs/guide/panel.md` +2/-1、`docs/reference/known-issues.md` +16/-8。
- **HEAD 领先 `v2.6.0` 四个提交**：`e4a457b`、`349b9cd`、`1afdbb2`、`52cba7b` —— 含一个新功能（新配置段）与三个用户可感知的行为修复，均未进 CHANGELOG（见中危 1）。

## 中危

### 中危 1：四个未发布提交（含一个新配置段）没有任何 CHANGELOG 条目

**本范围引入**：`e4a457b`（续跑）、`349b9cd`（锁误报恢复）、`1afdbb2`（重复投递）、`52cba7b`（归属闸门）。

`CHANGELOG.md:5-11` 的 `[Unreleased]` 段只有一条 CI tar 通告；`e4a457b` 引入的 `resume.enabled` / `resume.maxAttempts` 两个配置项、`349b9cd` 的“心跳误报不再交出聊天与面板”、`1afdbb2`/`52cba7b` 的“同一条消息不再投两遍 / 不再投已归别人的聊天”都没有对应条目：

```bash
git log --oneline v2.6.0..HEAD          # 4 个未发布提交
git diff 38d7b39..HEAD -- CHANGELOG.md  # 只多一条 CI 通告
grep -n "resume\|续跑" CHANGELOG.md     # 只有两处历史无关行（693、982）
```

**影响**：

1. 这四个提交是用户能直接感知的：模型会在被打断后自己接着做完（群里的行为明显变了），锁误报恢复后聊天不再被丢，重复投递不再出现；发布说明里一个字都没有。
2. `resume.*` 是新增配置段，面板配置页也新增了 `resume` 分组（`src/config/fields/core.ts:75`、`docs/guide/panel.md`），文档里已经写好（`docs/guide/configuration.md:232-233`），但发布说明没有 —— 用户升级后不会知道这两个开关存在。
3. 下一轮发版时，维护者只能靠 `git log` 拼发布说明，容易再漏一条；上一轮 2928969 审计已用过同类判例。

**复现**：

```bash
git log --oneline v2.6.0..HEAD
sed -n '1,12p' CHANGELOG.md
```

**建议**：

1. 在 `[Unreleased]` 段补四条：`Added` 记 `resume.enabled` / `resume.maxAttempts` 与“意外中断后自动续跑”，`Fixed` 记锁心跳误报恢复、重复投递、归属闸门。
2. 发版时保证 tag 指向的提交在 CHANGELOG 里有对应段，跑 `bun run release:check`。

### 中危 2：续跑预算与“用户喊停”标记都不落盘，重启即可绕过上限、也可以无视 `/stop`

**本范围引入**：`e4a457b`。

`ChatState` 里新增了三个字段（`src/session/storage-schema.ts:365-369`）：

```ts
resumeAttempts: number
resumeNeeded?: boolean
stopRequestedAt?: number
```

但真正落盘的交接格式只带走了 `resumeNeeded`：

```ts
// src/session/handover.ts:50-67
export function toStoredState(state: HandoverState): HandoverState {
  return {
    ...
    ...(state.resumeNeeded ? { resumeNeeded: true } : {}),
  }
}
// src/session/handover.ts:87-106：parseStoredState 同样只读 resumeNeeded
```

`resumeAttempts` 与 `stopRequestedAt` 没有进入 `HandoverState`（`src/session/handover.ts:196` 只声明了 `resumeNeeded`），而每次新建聊天状态时计数归零：

```ts
// src/session/manager/state.ts:119
resumeAttempts: 0,
```

**影响**：

1. **上限可以被重启绕过**：`resume.maxAttempts` 限制的是“同一轮连续中断的次数”，但计数只活在内存里。插件重启、实例被接管、跨进程交接之后预算回到 0 → 连续中断的用户会看到模型无限续跑，上限形同虚设。
2. **`/stop` 会被无视**：`/stop` 只在内存里写标记（`src/session/manager/lifecycle.ts:77-81`），依赖它来判断“这个中断是不是用户喊停”（`src/session/manager/delivery.ts:417-421`）。用户喊停后进程重启，再收到同一个会话的中断事件时标记已经没了 → 这次中断被当成意外中断 → 模型继续跑，用户喊停无效。
3. 交接场景同理：`settleHandoverState` 与 `adoptHandover`（`src/session/manager/handover-flow.ts:203-217`、`278-296`）都能把“待续跑”交给接手方，但接手方的预算是从 0 开始的。

**复现**：

```bash
grep -n "resumeAttempts\|stopRequestedAt" src/session/handover.ts src/session/manager/state.ts
# handover.ts 里只有 resumeNeeded，state.ts 里 resumeAttempts 恒为 0
```

（按 `tests/session-resume.test.ts` 的 `createWorld()` 夹具也能直接看到：`exportHandover()` → 新实例 `adoptHandover()` 后再 `handleExecutionEnd()`，续跑次数从 1 重新数。）

**建议**：

1. 把 `resumeAttempts` 与 `stopRequestedAt` 纳入 `toStoredState` / `parseStoredState`（`HandoverState` 相应加两个可选字段，缺省时按 0/undefined 处理，保证旧记录可读）。
2. 续跑预算应按“会话 + 轮次”而不是“进程内计数”记账，否则每次交接都会重置。
3. 补两条用例：交接后 `resumeAttempts` 不归零；`/stop` 后重启再收到中断事件不续跑。

### 中危 3：放弃聊天归属与在途状态导出之间没有顺序保证，缓冲消息可能被静默丢弃

**本范围引入**：`349b9cd`（归属放弃路径）、`52cba7b`（投递闸门）、`1afdbb2`（`onLost` 改为 await）。

三条路径各自都对，但没有串成一条有序的链：

```ts
// src/runtime/chat-ownership.ts:243-245（心跳复核后确认易主）
this.locks.delete(key)              // 归属先丢：ownership.owns(target) 立刻为 false
await this.onLost?.(target)         // 之后才把在途状态导出到共享存储

// src/session/manager/delivery.ts:127-132（投递入口）
if (host.ownsChat && !host.ownsChat(state.target)) {
  host.logger.warn(`… 丢弃本地的在途消息`)
  state.buffer = []                 // 归属已失 → 本地缓存直接清空
  state.pending = undefined
  ...
  return
}

// src/session/manager/handover-flow.ts:108-115（导出：不取 target 互斥锁）
export async function handoverChat(host: ManagerHost, target: ChatTarget): Promise<void> {
  const state = host.states.get(targetKey(target))
  const item = await exportChatState(host, state)   // 读的就是上面被清空的 state.buffer
  ...
}
```

`deliver()` 全程在 target 互斥锁内（`src/session/manager/delivery.ts:319`、`405`、`456`），而 `handleCompromised` 的归属放弃与 `handoverChat` 的导出**都不在**这把锁里。于是存在两种相反的错位：

- **易主路径（`chat-ownership.ts:243-245`）**：归属先丢 → 期间到达的 `deliver()` 命中闸门 → `state.buffer = []` → 随后 `handoverChat` 导出的就是空缓存。这批消息**既没投出去，也没交给接手方**，用户侧表现为消息被静默吞掉。
- **让路路径（`chat-ownership.ts:152-156`）**：先导出、后放锁，导出期间本实例仍然“拥有”这个聊天 → 并发的 `deliver()` 会把同一批消息投出去，接手方随后又投一遍 → 同一段对话里出现两次，正是 `1afdbb2`/`52cba7b` 想避免的重复。

`delivery.ts:125-126` 的注释“交接时在途状态已经交给接手方了，这里再投一遍”正是在假设“导出一定早于丢弃”，而代码没有保证这一点。

**影响**：

1. 聊天锁被别的进程真接管（或心跳误报后复核判定易主）时，用户刚发但还没投出去的消息可能凭空消失，日志只有一行 warn。
2. 同一时刻，让路路径可能把同一批消息投两遍 → 模型答两次。
3. 交接写盘失败时（`src/index.ts:188-190` 只 warn）本地缓存照样被丢弃 → 消息彻底丢失。

**复现**（需要构造时序，建议写成回归用例）：

```bash
# 1) 让归属易主与投递同时发生：两个实例抢同一个聊天 + 手写持锁者标识
#    （见 tests/lock-recovery.test.ts 的 takeOver() 手法）
# 2) 断言：消息要么被旧属主投出，要么出现在新属主的 prompt 里，不能两边都没有
```

`tests/duplicate-delivery.test.ts:147-179` 已经覆盖了“旧属主不再投递”这一半，但没有断言“新属主确实收到了这批消息”，缺口正好落在这里。

**建议**：

1. 把“导出在途状态 + 丢弃本地缓存 + 放弃归属”放进同一把 target 互斥锁里（`handoverChat` 与 `deliver` 用的是同一个 `targetMutex`，只差一层）。
2. 或者统一顺序：先导出、后放弃归属（`yieldToIntent` 已是这个顺序），并让 `deliver()` 的丢弃分支只做标记、不清缓存，由交接流程在锁内清。
3. 补一条用例断言“消息不会两边都没有”。

## 低危

### 低危 1：`resumeInflight` 先清标记再判上游是否还在跑，待续跑标记会被丢掉

**本范围引入**：`e4a457b`。

```ts
// src/session/manager/delivery.ts:456-463
await targetMutex(host, state.target).runExclusive(async () => {
  if (!state.resumeNeeded) return
  state.resumeNeeded = undefined      // 先清
  const sessionID = state.sessionID
  if (!sessionID || !state.current || !state.awaitingSend) return
  if (await sessionRunning(host, sessionID)) return   // 上游还在跑 → 标记已经被清掉了
  const outcome = await resumeTurn(host, state, sessionID)
```

**影响**：接手方接手时若上游那一轮还在跑，标记被清掉后就靠上游自己再发一次结束事件来续跑。上游若不再发事件（会话被丢弃、事件丢失），这一轮永远不会被续跑，也没有提示 —— 表现为“消息进了群但没人回”。清标记应放在判定之后，或上游仍在跑时把标记放回去。

**复现**：`tests/session-resume.test.ts` 的 `createWorld()` 里有 `busy` 集合，可让 `session.get()` 返回 busy 再断言 `resumePending()` 的结果。

### 低危 2：初始化失败时会把已经接手的锁放掉，但 `ServiceLock` 仍以为自己持有

**本范围引入**：`9ca289a`。

```ts
// src/index.ts:112-121
try {
  return await this.run(ctx, carry, inherited, restart, lockBox) // run() 里已 serviceLock.adopt(inherited)
} catch (error) {
  await releaseInheritedLock(inherited) // 放掉的是已经接手的锁
  throw error
}
```

`adopt()` 成功后 `ServiceLock.this.lock` 已经指向这把锁（`src/runtime/service-lock.ts:107-113`），而 `claim()` 看到 `this.lock` 非空就直接返回 true（`src/runtime/service-lock.ts:68-69`）。于是 `run()` 在 adopt 之后抛错时：本实例的 `claim()` 误报 true → 对外服务面板，但它手里的锁已经被放掉，同进程其它实例可以抢到同一把锁 → 两个实例同时想服务 7391 面板。

**影响**：触发条件苛刻（adopt 之后的代码基本都自己 catch），后果是面板端口争用或状态快照被覆盖。属“交接成功但初始化失败”的边角路径。

**建议**：`releaseInheritedLock` 之前先确认这把锁没有被本代 `adopt`；或让 `ServiceLock` 记住“已放掉”的状态，`claim()` 不再按内存引用乐观返回。

### 低危 3：继承锁释放失败也照样通知别的实例来抢

**本范围引入**：`9ca289a`。

```ts
// src/index.ts:76-85
async function releaseInheritedLock(lock: FileLock | undefined): Promise<void> {
  if (!lock) return
  await lock.release().catch((error: unknown) => {
    console.error("[qq-bot] 释放继承的面板服务锁失败", …)
  })
  notifyLockReleased()      // 释放失败也通知
}
```

**影响**：释放失败（权限、目录被占用）时锁其实还在，但同进程其它实例会被叫醒去抢一把还活着的锁：抢不到 → 只是多一轮失败日志与 30 秒后的重试；抢到（锁其实已经易主的极端情况）则出现双面板。日志与实际状态不一致，容易误导排查。

**建议**：只在释放成功时 `notifyLockReleased()`，失败时记 error 并保留锁，等下一次清理步骤重试。

### 低危 4：聊天锁误报恢复期间存在“无锁窗口”

**本范围引入**：`349b9cd`。

```ts
// src/runtime/chat-ownership.ts:237-239
await discardFileLock(failed).catch(() => false) // 先删掉锁目录与持锁者标识
if (await this.reclaim(target, entry.role)) return // 再重新认领
```

`discardFileLock`（`src/file-lock.ts:172-179`）删的是锁目录与持锁者标识文件，锁在这一瞬间是“空”的；`reclaim` 再去 `acquireFileLock` 抢回来。这中间别的实例可能抢到同一个聊天。

**影响**：短暂双持有（同一个聊天被两个实例同时处理），与 `1afdbb2` 想消除的重复投递同类；窗口很短（一次 mkdir + 一次 rename），但聊天锁的抢占是每 5 秒一轮的定时器，撞上不是零概率。

**建议**：把“交还”与“重新认领”合成一步（例如先在内存里换 token，或用库自身的 `update` 续期而不是删目录），或接受这个窗口并在 `docs/reference/known-issues.md` 记一笔。

### 低危 5：`ServiceLock.reclaim` 期间面板状态短暂显示“未持锁”

**本范围引入**：`349b9cd`。

```ts
// src/runtime/service-lock.ts:214-231
if (this.lock !== failed) return false
this.lock = undefined          // 先清引用
lock = await acquireFileLock(serviceLockPath(), …)
```

**影响**：`held`/`isHeld` 在这段窗口里都是 false（`src/runtime/service-lock.ts:50-58`），面板状态接口会短暂显示未持锁；同时抢锁定时器（`registerServiceClaimTimer`）可能并发再抢一次，第二个拿到 `ELOCKED` 返回 false，不会真的双持锁。

**建议**：用独立的“正在重新认领”状态位表示，避免用 `this.lock` 同时表达“持有”和“正在换锁”。

### 低危 6：心跳误报但没抢回来时，守卫函数返回 `"held"`

**本范围引入**：`349b9cd`。

```ts
// src/runtime/lock-guard.ts:66-76
const recovered = await options.onHeld?.().catch(() => false)
if (recovered) return "held"
...
options.onLost()
return stillHeld ? "held" : "lost"     // 锁已交还、面板已让出，仍返回 "held"
```

**影响**：返回值语义与事实不符：锁已经交还、面板已经让出，却报告“锁还在手上”。当前唯一的调用方靠 `!recovered` 兜住了（`src/runtime/service-lock.ts:202`），但这个约定没有写在类型注释里，换个调用方就会误判成“还持着锁，不用让面板”。

**建议**：把返回值改成三态（`held` / `lost` / `lost-after-false-alarm`），或把“误报但没抢回来”归到 `lost` 并单独带一个原因字段。

### 低危 7：续跑提示受失败提示冷却限制，可能被吞掉

**本范围引入**：`e4a457b`。

```ts
// src/session/manager/resume.ts:70
if (attempts === 1) await notifyFailure(host, state, RESUME_NOTICE) // 不带 force
```

`notifyFailure` 对同一目标有冷却（`src/session/manager/turns.ts:162-173`，`FAILURE_NOTICE_INTERVAL_MS`），刚失败过的聊天在冷却期内不会再收到提示；而“用尽次数”的提示走了 `force`（`resume.ts:51`），用户一定看得到。

**影响**：用户看到模型莫名其妙接着干活，却没收到“正在接着完成”这句提示，行为显得莫名其妙。

**建议**：首次续跑提示也走 `force`（它是状态说明，不是失败告警），或用独立的状态提示通道。

### 低危 8：空正文轮次被当作“已投递”，消息静默丢弃

**本范围引入**：`1afdbb2`。

```ts
// src/session/manager/delivery.ts:232-236
if (!turn.text.trim()) {
  host.logger.warn(`${label} 丢弃一轮空消息，不投进会话`)
  endTurn(host, state, "dispatch: 空消息")
  return true // 返回 true = 已投递
}
```

**影响**：调用方（`deliver()`）据此清掉 `pending`、不再重试，这一轮连同它带的附件一起消失，只有日志可查。这是刻意的设计（空壳轮次投进去只会让模型对着历史空转），但“静默丢弃 + 返回 true”的组合容易让人误以为消息已送达；CHANGELOG 与 `docs/guide/configuration.md` 都没有提这条行为。

**建议**：在 CHANGELOG 或已知问题文档里写一句“空正文轮次不投”；返回码语义可在注释里点明。

### 低危 9：退避等待期间发不出消息，既不排队也不重试

**本范围引入**：`845aa35`。

```ts
// src/naplink/client.ts:258-266
async ensureConnected(): Promise<boolean> {
  if (this.connected) return true
  if (this.retryTimer) {
    this.logger.info("NapCat 未连接，退避重试中，本次发送跳过")
    return false
  }
  ...
}
```

**影响**：退避窗口最长 30 秒。这段时间里模型调用发送工具时，`checkSendable`（`src/tools/qq/context.ts:136-139`）拿到 false → 模型收到“error: NapCat 未连接，消息未发送；请稍后重试”，这一轮的发送就白跑了；插件自己发的提醒与失败提示走 `sendPayload` 直连 API（`src/messaging/send.ts:21-25`），断开时直接抛错、只留一条 error 日志（`src/messaging/send.ts:94-96`），同样不重试。2.6.0 的 CHANGELOG 只写了“按指数退避重试”，`docs/guide/configuration.md:141-145` 也只写了重连节奏，都没有写“退避期间发不出去”。

**建议**：在配置指南里补一句；或把退避期间的发送挂起，到重连成功后补发（改动较大，取决于维护者取舍）。

### 低危 10：生产模块为测试开只读入口

**本范围引入**：`bbdd8fa`。

```ts
// src/index.ts:37-48
let lastCleanup: Cleanup | undefined
export function lastCleanupChain(): Cleanup | undefined {
  return lastCleanup
}
```

**影响**：`src/index.ts` 是插件入口，这份导出随包发布；模块级可变状态在多代并存（重启、location 并存）时只保留最后一次初始化的快照，测试读到的可能不是它想断言的那一代。功能无影响，属于测试便利性换来的一点生产面。

**建议**：可以接受；若要收紧，把快照挂到 `SetupGeneration` 上由测试从 `setup()` 的返回值里取。

### 低危 11：新行为缺回归用例，三处风险点目前没有断言

**本范围引入**：`e4a457b`、`349b9cd`、`1afdbb2`、`52cba7b`。

本轮新增的测试质量整体不错（`tests/session-resume.test.ts`、`tests/lock-recovery.test.ts`、`tests/duplicate-delivery.test.ts`、`tests/naplink-backoff.test.ts`、`tests/plugin-harness.ts` + `plugin-startup/plugin-restart`），但下列行为没有断言：

| 缺口                                       | 相关提交  | 现状                                                      |
| ------------------------------------------ | --------- | --------------------------------------------------------- |
| 续跑预算跨重启/交接不归零                  | `e4a457b` | 无用例（见中危 2）                                        |
| `/stop` 后重启再收到中断事件不续跑         | `e4a457b` | 无用例（见中危 2）                                        |
| 归属易主时“消息不会两边都没有”             | `52cba7b` | 只断言旧属主不再投递，未断言接手方收到                    |
| `reclaim` 期间锁目录被删、重新认领的中间态 | `349b9cd` | 只断言最终仍持有（`tests/lock-recovery.test.ts:103-127`） |

**建议**：补上这四条断言；其中前两条能直接挡住中危 2。

## 核对通过的部分

- **面板服务锁跨代交接**（`9ca289a`）：交接时序 `handover()` → `dispose()` → `initialize()`（`src/restartable.ts:47-76`）核对无误：`handOver()` 清空 `this.lock` 但不释放（锁的心跳继续，别的进程抢不走），清理步骤的 `releaseLock()` 因 `this.lock` 已空返回 false → 不释放、不通知（`src/runtime/plugin-cleanup.ts:99-114`）；新一代 `adopt()` 后 `claim()` 直接命中内存引用（`src/runtime/service-lock.ts:68-69`），面板由新一代继续服务。`handover`/`carry`/`lockBox` 三处的锁引用归属一致，卸载兜底（`src/index.ts:394-400`）不会重复释放。
- **退避重连**（`845aa35`）：`backoffDelay` 的抖动落在基准的 [1-jitter, 1] 倍区间，`Backoff` 的阶梯与 `reset()` 语义正确；`ensureConnected` 与 `attemptConnect` 共用同一个 `pendingConnect`，不会并发握手；`dispose()` 先置 `disposed` 再清定时器；`link.on("disconnect")` 触发时 SDK 已把状态置为 disconnected（`node_modules/@naplink/naplink/dist/index.js` 的 `setState` → `onStateChange` → `emit("disconnect")`），`handleDisconnect()` 里的 `if (this.connected) return` 不会误判。
- **主动说话与连接状态**（`d73ec07`、`1eb51d3`）：断线时心跳记 `missedTick` 并跳过，恢复后 `catchUp()` 排到 tick 互斥锁后面补跑一次（`src/runtime/proactive.ts:92-118`），订阅在卸载时按 `CleanupOrder.events` 注销；主动搭话的轮次不会被续跑（`src/session/manager/resume.ts:41`）。
- **面板连接状态展示**（`f416353`）：状态快照新增 `state`/`nextRetryAt`（`src/panel/status.ts:45-60`、`182-196`），前端 `formatConnectionState` 对老服务端的状态缺失做了回退（`web/src/lib/format.ts:58-67`），类型定义与后端一致；`retryAt` 在连接成功、清除定时器、释放时都会置空（`src/naplink/client.ts:342-347`、`362-367`），不会留下过期的“下次重连”。
- **锁误报恢复**（`349b9cd`）：`liveLocks` 让已交还/已释放的锁不再上报心跳异常（`src/file-lock.ts:55-60`、`124-128`）；proper-lockfile2 在 compromise 时已停掉心跳定时器并标记 released，`discardFileLock` 不调用 `release()` 不会留下定时器泄漏；误报与真易主的判定以持锁者标识为准，与 `revalidateFileLock` 的口径一致。
- **重复投递**（`1afdbb2`）：`onLost` 改为 await 后确实在放锁之前写完在途状态（`src/index.ts:183-191`、`src/runtime/chat-ownership.ts:152-156`）；交接与补历史两侧都记住了已收消息 id（`src/session/manager/handover-flow.ts:212`、`314-319` → `src/session/manager/messages.ts:68-74`、`delivery.ts:211` 的 `exclude`），NapCat 重连重放的消息不会既进历史又被投一遍。
- **配置与文档**：`resume` 分组已登记（`src/config/fields/core.ts:75`），两个字段都是 hot（改完立即生效）；`docs/guide/configuration.md:232-233`、`376-381` 有对应的取值与行为说明；`docs/guide/panel.md` 的分组列表同步加了 `resume`；`docs/reference/known-issues.md` 的 tar 通告条目从 18 条更新到 21 条并写明了两条新通告的成因与影响，口径与 `package.json` 的豁免名单一致。
- **CI 豁免**（`4336694`、`9ad2c3a`）：两次都只是往 `audit:prod` 追加逐条 `--ignore`，没有放宽 `--audit-level=high`，其余新通告仍会让 CI 变红；豁免理由写在已知问题文档里，与上一轮的口径一致。
- **发版**（`b1018a8`、`38d7b39`）：两个 tag 都指向各自的 release 提交；npm 的 `gitHead` 与 `v2.6.0` 一致；2.6.0 段描述的退避重连、面板连接状态、主动说话跳过与补跑、面板重启归属与代码一致。

## 遗留风险

- 锁心跳误报恢复仍依赖「先删锁目录再重新认领」，中间存在无锁窗口；重新认领后会复核持锁者标识，被别人抢走就不再认领（低危 4 的残留）。
- 归属易主与在途导出已经收进同一把 target 互斥锁，但「归属失效」与「导出」仍是两步：归属失效之后到达的消息归接手方，本实例不会再投。
- 退避窗口（最长 30 秒）内发不出消息且不补发：模型这一轮的发送白跑，插件自己的提示只剩一条 error 日志（低危 9 写进了配置指南，行为本身未改）。
- 续跑预算与 `/stop` 标记现在跟着在途记录落盘，旧版本留下的记录没有这两个字段：升级前的在途轮次仍按「没续跑过、没喊停」处理。

## 修复状态

维护者裁定「全部修复」，逐条处理如下（提交信息见 `CHANGELOG.md` 的 `[Unreleased]`）：

| 编号    | 处理方式                                                                     | 落点                                                                                                                                                                   |
| ------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 中危 1  | `[Unreleased]` 补上续跑、锁误报、重复投递、归属闸门与本轮修复的条目          | `CHANGELOG.md`                                                                                                                                                         |
| 中危 2  | `resumeAttempts`、`stopRequestedAt` 纳入在途记录与交接状态，旧记录按缺省兼容 | `src/session/storage-schema.ts`、`src/session/manager/storage.ts`、`src/session/manager/restore.ts`、`src/session/handover.ts`、`src/session/manager/handover-flow.ts` |
| 中危 3  | 归属先失效，在途状态在同一把 target 互斥锁里导出，写盘成功才清本地缓存       | `src/runtime/chat-ownership.ts`、`src/session/manager/delivery.ts`、`src/session/manager/handover-flow.ts`                                                             |
| 低危 1  | 上游还在跑时保留续跑标记，判完再清                                           | `src/session/manager/delivery.ts`                                                                                                                                      |
| 低危 2  | 交接盒记住 `ServiceLock`，初始化失败时按它放锁                               | `src/index.ts`、`src/runtime/carry.ts`                                                                                                                                 |
| 低危 3  | 锁没真的放掉时不通知别的实例                                                 | `src/index.ts`                                                                                                                                                         |
| 低危 4  | 重新认领后复核持锁者标识，被别人抢走就不再认领                               | `src/runtime/chat-ownership.ts`                                                                                                                                        |
| 低危 5  | `reclaim` 期间不再清掉 `this.lock`，恢复窗口一直算持锁                       | `src/runtime/service-lock.ts`                                                                                                                                          |
| 低危 6  | 守卫只在锁抢回来时返回 `"held"`，否则一律 `"lost"`                           | `src/runtime/lock-guard.ts`                                                                                                                                            |
| 低危 7  | 首次续跑提示走 `force`，不受失败提示冷却影响                                 | `src/session/manager/resume.ts`                                                                                                                                        |
| 低危 8  | 空正文轮次按「已处理完」收尾，注释与 CHANGELOG 写明                          | `src/session/manager/delivery.ts`、`CHANGELOG.md`                                                                                                                      |
| 低危 9  | 退避窗口内发不出消息写进配置指南                                             | `docs/guide/configuration.md`                                                                                                                                          |
| 低危 10 | 去掉生产模块的测试入口，快照改由 `plugin-cleanup` 的包装取                   | `src/index.ts`、`tests/plugin-startup.test.ts`                                                                                                                         |
| 低危 11 | 补齐四条缺口用例                                                             | `tests/session-resume.test.ts`、`tests/handover-storage.test.ts`、`tests/lock-recovery.test.ts`                                                                        |

修复后的验证：`bun run typecheck`、`bun run lint` 均 exit 0；`bunx vitest run` **78 文件 / 1389 用例全绿**（14.71s）。
