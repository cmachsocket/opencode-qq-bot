# 会话管理专项审计

审计对象：`src/session/manager.ts`（会话绑定 / 共享状态 / 上游轮次判定 / 消息队列四件事耦合在一起的部分）。

审计依据：`docs/reference/known-issues.md` 里「TODO：会话管理要单独审计」的 10 条疑点与验收标准
（每条疑点要么有结论，要么转成 known-issues 条目，不留「大概是安全的」）。

审计时间：2026-11-29，审计范围为 `5744ec3`（`fix: recover rejected souls and keep adopted messages flowing`）。

修复时间：2026-11-29（同日）。10 条疑点里 8 条按审计给的修法改掉，1 条按「明确不支持降级」
处理，1 条判定为没问题；审计另外确认的那个问题一并修掉。下表的「处理」列是最终状态。

## 结论汇总

| #   | 疑点                   | 结论                                                              | 处理                         |
| --- | ---------------------- | ----------------------------------------------------------------- | ---------------------------- |
| 1   | 版本号的时间基准       | 有问题：时钟回拨后在途记录再也写不进去                            | 已修：在途记录改用单调版本   |
| 2   | 墓碑与绑定的合并顺序   | 没问题：墓碑与绑定都按版本比较，不会误删更新的绑定                | 无需改动                     |
| 3   | 交接路径没有打通新机制 | 有问题：交接不带绑定版本与轮次开始时间                            | 已修：交接带上版本           |
| 4   | `/stop` 的打断判定     | 正常路径没问题，与 `/reset` 的口径不一致                          | 已修：两处统一成 `=== true`  |
| 5   | `/compact` 的判忙      | 有问题：与已有条目「重启后消息卡在队列」同根因                    | 已修：判忙只认上游           |
| 6   | 全局会话搜索           | 没问题：最坏扫描 9000 条记录、45 次 list 调用；跨目录只按标记匹配 | 无需改动                     |
| 7   | 机器锁易主的时序       | 有问题：最长一个心跳周期（30 秒）的窗口                           | 已修：持锁者标识文件         |
| 8   | `/stop` 与长回合的交错 | 状态一致没问题；副作用是 `/stop` 之后模型仍可能发出消息           | 已修：会话带「已停止」标记   |
| 9   | 队列与状态的一致性     | 有问题：失败批次重试不检查上游状态                                | 已修：忙判定收进投递入口     |
| 10  | 共享状态文件的格式演进 | 有问题：降级会丢掉全部绑定                                        | 明确不支持降级（见发布说明） |

审计过程中另外确认了一个不在疑点清单里的问题：**重启后的第一次投递绕过了「上游仍在执行」判定**
（严重度最高）。已修：忙判定移到投递入口，且不再依赖 `verifiedSessions`。

## 修复记录

按审计给的修法改完，实际落点：

1. **在途记录用单调版本**（疑点 1）：新增 `inflightAt: Map<string, number>` 基线，
   `dispatch()`、`handleIdle()` 的提醒轮次、`proactive()` 都用 `nextTurnVersion()` 取版本
   （`Math.max(Date.now(), 基线 + 1)`）；`load()`、`restoreInflight()` 读回存储里的版本时抬高基线，
   `writeInflight()` 合并前也按存储版本抬一次（跨实例时钟差不再永久压制本地写入）。
   `endTurn()` 的墓碑用同一个版本。
2. **交接带上版本**（疑点 3）：`HandoverState` 增加 `turnStartedAt` 与 `historyDone`，
   `exportHandover()` 导出、`adoptHandover()` 恢复，并用它抬高在途版本基线。
3. **打断判定统一**（疑点 4）：`stopTarget()` 与 `detachSession()` 都用
   `result?.interrupted === true`，抛异常按未打断处理。
4. **忙判定收进投递入口**（疑点 9 与额外发现）：抽出 `upstreamBusy(state)`，
   `deliver()` 在开头判定，冻结批次重试与新批次共用同一条判定（上游在跑时不计失败次数，
   批次与消息都留在队列里）。判定不再依赖 `verifiedSessions`——恢复出来的绑定第一次投递
   也会走这条判定，`readBindings()` 因此不需要再登记会话。
5. **`/compact` 只认上游**（疑点 5）：判忙改成 `upstreamBusy(state)`，不再看 `state.current`。
6. **轮次结束统一清 `awaitingSend`**（疑点 9）：`endTurn()` 里统一置 false；
   `handleIdle()` 先把 `awaitingSend` 取到局部变量再清轮次，提醒逻辑不受影响。
7. **`/stop` 之后禁发**（疑点 8 的副作用）：`ChatState` 增加 `stopped` 标记，
   `stopTarget()` 在上游那一轮确实在跑时置位、新一轮投递时清位，上游空闲或轮次结束后也清位；
   发送守卫在没有活动轮次且带标记时拒绝发送。
8. **机器锁易主立刻可见**（疑点 7）：锁目录旁边写一个持锁者标识文件（随机 token，原子改名写入），
   `BotLock.isHeld()` 校验 token 是不是自己的；`canWrite` 改用它，锁被接管后旧实例在写共享状态
   之前就会发现，不再等一个心跳周期。没有用「比对锁目录 inode」：接管方重建目录时可能拿到
   同一个 inode（ext4 优先复用刚释放的 inode）。
9. **降级明确不支持**（疑点 10）：不维护旧格式的绑定表，发布说明写明降级前先 `/reset` 相关聊天。

## 逐条结论

### 1. 版本号的时间基准 —— 有问题（已修）

版本有三个来源：

- 绑定版本：`bindSession()` 用 `Math.max(Date.now(), previous + 1)`（`src/session/manager.ts:2310`），
  `previous` 取 `bindingAt` 与 `unboundAt` 的较大值，同一实例内单调。
- 在途轮次版本：`dispatch()` 直接写 `state.turnStartedAt = Date.now()`（`src/session/manager.ts:1754`），
  `writeInflight()` 拿它当版本（`src/session/manager.ts:921`）。
- 在途轮次墓碑：`endTurn()` 用 `state.turnStartedAt ?? state.lastDispatchAt ?? Date.now()`
  （`src/session/manager.ts:1348`），同样没有单调下限。

`mergeTable()` 的判定是「本地版本 > 存量版本才覆盖」（`src/session/manager.ts:777`）。因此：

- **时钟回拨**（NTP 回跳、运维改时间、虚拟机快照恢复）会让新版本小于存量版本：新一轮的在途记录
  写不进去，旧记录成为该目标在途表里永久的上界；那一轮结束时写的墓碑版本同样偏小，也删不掉旧记录
  （`src/session/manager.ts:783`）。已复现，见「复现方式」里的时钟回拨用例。
- **跨实例时钟不一致**时，「谁更新」完全由墙上时钟决定：时钟快的实例写的版本会一直压制时钟慢的实例，
  直到后者追上。这是设计取舍，代码与文档里都没有写明。
- **绑定表不受影响**：`bindSession()` 有 `previous + 1` 的下限，且 `readBindings()` 用存储里的版本
  恢复基线（`src/session/manager.ts:589`）。

影响：该聊天的「在途轮次」记录被冻结在旧值上，直到系统时钟追上旧版本为止。这期间重启，
`restoreInflight()` 恢复的是旧记录（角色、`awaitingSend`、`reminders` 都是旧的）。

修法：在途记录也用单调版本——加一个 `inflightAt: Map<string, number>` 基线（照 `bindingAt` 的写法），
写入时取 `Math.max(Date.now(), 基线 + 1)`，读回时用存储里的版本更新基线；`endTurn()` 的墓碑版本用同一个值。

### 2. 墓碑与绑定的合并顺序 —— 没问题

`writeBindings()`（`src/session/manager.ts:794`）的顺序与判定：

1. 墓碑取存储与本地较新的一条（`:804`）；
2. 逐条比较本地绑定与墓碑：墓碑存在时，只有「存储里的绑定比墓碑新」或「本地绑定比墓碑新」才删墓碑，
   否则丢弃本地绑定（`:814`）；墓碑不存在或本地更新时，才在本地版本比存储版本新时覆盖（`:825`）；
3. 墓碑盖掉存储里不比它新的绑定（`:828`）。

结论：**更新的绑定不会被误当成过期绑定删掉**。本地持有的旧绑定也盖不掉存储里的新绑定（`:825` 的
`entry.at > current.at` 条件）。墓碑先落盘、绑定后落盘（`:846`、`:854`），中途崩溃时墓碑仍然拦得住
旧绑定复活。唯一残留的假设是「版本大小代表新旧」，而版本来自墙上时钟——这一点归到疑点 1。

### 3. 交接路径没有打通新机制 —— 有问题（已修）

`exportHandover()`（`src/session/manager.ts:1033`）导出 `current` / `awaitingSend` / `reminders` /
`lastDispatchAt` / `idleAt` / `buffer` / `pending` / `pendingAttempts` / `collectUntil`，
**不带绑定版本、墓碑、`turnStartedAt`、`historyDone`、`sessionCreated`**。

- 绑定：接手方走 `bindSession()`，按当前时间写新版本（`:2311`），比旧实例的版本新 → 旧实例滞后落盘
  不会覆盖，安全。
- 在途记录：接手方没有 `turnStartedAt`，版本退回 `lastDispatchAt`（`:921`），可能小于旧实例写的
  `turnStartedAt` → 合并写时旧记录胜出 → 接手方的在途状态写不进去。
- 历史：`historyDone` / `sessionCreated` 也没带过去，接手后第一次会重新补一次历史（由
  `restoredPositions` 缓解，不会重复投递已经收过的消息）。

修法：交接数据带上 `turnStartedAt`（或直接带在途记录的版本），接手方用它作为该目标在途版本的基线。

### 4. `/stop` 的打断判定 —— 正常路径没问题，口径不一致（已修）

上游返回类型是 `SessionInterruptResponse = { interrupted: boolean }`，`interrupted` 是**必填布尔**
（`node_modules/@opencode/client/dist/promise/generated/types.d.ts:165`）。因此在正常路径上
`result?.interrupted !== false`（`src/session/manager.ts:1194`）与 `=== true` 等价，原先「返回值语义没核实」
的疑问可以结掉。

不一致在于两处对「打断是否成功」的判断口径不同：

- `stopTarget()`（`:1194`）：把 `undefined` 当成「已打断」，异常时算「没打断」。
- `detachSession()`（`/reset` 路径，`:1265`）：根本不读返回值，只要不抛异常就算「已打断」。

修法：两处统一成 `result?.interrupted === true`，异常按未打断处理。

### 5. `/compact` 的判忙 —— 有问题，与已有条目同根因（已修）

`compactTarget()` 判忙用 `state.current !== undefined || (await this.sessionRunning(sessionID))`
（`src/session/manager.ts:1227`）。后半段与已有条目「重启后消息卡在队列」是同一个时间戳推断
（`time.busy > time.idle`）：上游卡住时 `/compact` 同样判 busy，压缩这条逃生通道会跟消息投递一起失效。

`state.current` 是插件本地事实，与上游状态可能不一致（见疑点 9 与第 8 节）。

修法：跟「重启后消息卡在队列」的方案 C / D 一起改——判忙只认上游事件
（`session.status` 的 `busy` / `idle`、`session.execution.*`），`state.current` 不参与判忙。

### 6. 全局会话搜索 —— 没问题

`findSessionCandidates()`（`src/session/manager.ts:2122`）分三轮收集，每轮命中上限
`SESSION_CANDIDATES` = 5（`:59`）：

| 轮次 | 范围     | 匹配条件                                  | 翻页上限                               |
| ---- | -------- | ----------------------------------------- | -------------------------------------- |
| 1    | 工作目录 | metadata 的 `qqTargetKind` + `qqTargetId` | 默认 20 页                             |
| 2    | 工作目录 | 标题 `QQ 群 <id>` / `QQ 私聊 <id>`        | 默认 20 页                             |
| 3    | 全局     | metadata                                  | `SESSION_SEARCH_PAGES` = 5 页（`:61`） |

每页 `PAGE_SIZE` = 200（`src/session/find.ts:7`），默认翻页上限 `MAX_PAGES` = 20（`src/session/find.ts:5`）。
最坏情况（一条都没匹配上，才会翻满页）= 2 × 20 × 200 + 5 × 200 = **9000 条会话记录、最多 45 次
`session.list` 调用**；之后 `pickRichestSession()` 还要对最多 5 个候选各读一次完整会话上下文
（`ctx.session.context()`，`:2170`、`:2186`）。

「别的项目里同名会话被接管」的概率可以排除：标题匹配只在本工作目录里做（`:2149`），跨目录只认
metadata 里的群号/私聊号（`:2126`）。同一个群号的会话即使建在别的项目目录里也会被认领——这是找回
自己聊天的设计意图，不是误接管。

可以收紧（可选）：给工作目录两轮也传 `maxPages: SESSION_SEARCH_PAGES`，最坏扫描量从 9000 降到 3000。

### 7. 机器锁易主的时序 —— 有问题，窗口有上界（已修）

机器锁的过期时间 `STALE_MS` = 120 秒、心跳间隔 `UPDATE_MS` = 30 秒（`src/bot-lock.ts:23`、`:25`）。
锁被判 stale、被别人接管之后，旧实例要等到下一次心跳才会收到 `onCompromised`
（`src/bot-lock.ts:60` → `src/index.ts:354`），因此：

- 从「锁失效」到「旧实例知道锁没了」之间，最长有**一个心跳周期（30 秒）**的窗口；
- 这段时间里旧实例仍然认为持锁 → `canWrite()` 为真（`src/index.ts` 里 `canWrite: () => botLock !== undefined`）
  → 仍会写共享状态。

正常交接是安全的：卸载时先交接在途状态、再落盘、最后才释放机器锁
（`CleanupOrder`：handover 10 → manager 40 → persist 50 → lock 130）。写共享状态本身还有第二道防线：
要先拿跨进程写锁（`src/state-lock.ts`），拿到锁之后会再查一次 `writable()`
（`src/session/manager.ts:672`）。真正冲掉新状态需要同时满足：锁被判 stale + 旧实例在这 30 秒内落盘 +
版本比较让旧值胜出（要时钟也偏快）。

修法：`canWrite` 改成主动校验（例如写之前确认锁目录的修改时间还在心跳窗口内），或把 `UPDATE_MS`
调到 10 秒以缩短窗口。

### 8. `/stop` 与长回合的交错 —— 状态一致没问题（副作用已修）

两条路径都在同一个 `targetMutex` 里执行：`stopTarget()`（`:1179`）、`handleExecutionEnd()`（`:1906`）、
`handleIdle()`（`:1810`），因此不会真正交错。

- **回合先收尾、`/stop` 后到**：`handleExecutionEnd()` → `endTurn()` → `awaitingSend = false` →
  `idleAt = now` → `drain(state, true)`；随后 `/stop` → 打断 → `endTurn()` → `awaitingSend = false` →
  `reminders = 0` → `idleAt = now` → 需要时补一句「已停止」。结果一致。
- **`/stop` 先到**：`stopTarget()` → 打断 → `endTurn()` → `awaitingSend = false` → `idleAt = now`；
  随后迟到的结束事件 → `handleExecutionEnd()` → `awaitingSend` 已是 false，不再补提示 → `endTurn()` 幂等
  → `drain()` 无事可做。结果一致。

`endTurn()` 被调用两次时墓碑版本会从 `turnStartedAt` 变成 `lastDispatchAt`（后者更大），只会让墓碑更靠后，
不会误删记录。

**副作用**：`/stop` 只清了本地轮次状态，没有阻止上游那一轮继续调用发送工具。发送去重守卫在没有活动轮次时
直接放行（`src/tools/send-guard.ts:38`）；群里靠 `replyAllowed` 拦住（`src/session/manager.ts:1434`），
私聊默认放行 → `/stop` 之后模型仍可能把消息发出去。修法：给会话加「已停止」标记，没有活动轮次且带标记时
拒绝发送。

### 9. 队列与状态的一致性 —— 有问题（已修）

三个事实源没有对齐：

1. **冻结批次重试在忙判定之前**：`deliver()` 先重试 `state.pending`（`:1641`），忙判定在后面（`:1674`）。
   上游还在跑的时候，冻结的批次也会被重新投进去，覆盖 `state.current`。已复现，见「复现方式」里的失败批次重试用例。
2. **`endTurn()` 不重置 `awaitingSend`**（`:1329`）：`handleIdle()` 的早退分支（`:1824`）会留下
   `current === undefined && awaitingSend === true` 的组合。当前无害（`activeTurn()` 以 `state.current`
   为准，`:1018`），但属于非法组合。
3. **`state.current` 与上游状态各说各话**：`state.current` 是插件本地事实，上游是否在执行是另一个事实
   （时间戳推断）。

按审计方法里的「状态机化」要求，把 `state.current` / `awaitingSend` / `buffer` / `pending` 的合法组合
与全部赋值点对了一遍：除上面第 2 条那一处，没有其它非法组合。

修法：把「上游是否在执行」的判定收进唯一投递入口（`dispatch()` 之前），让冻结批次重试与新批次投递走同一条
判定；`endTurn()` 里统一把 `awaitingSend` 置 false。

### 10. 共享状态文件的格式演进 —— 有问题（按「明确不支持降级」处理）

- 旧版（`27a46fc^`）写的是 `Record<string, string>`：读的时候只认字符串
  （`git show 27a46fc^:src/session/manager.ts` 第 443 行），写回时整表覆盖（同文件第 515-519 行）。
- 新版写的是 `{ sessionID, at }` 对象（`src/session/manager.ts:794`）。新版读旧格式没问题
  （`parseBindings()` 兼容，`:140`，旧格式版本记 0）。
- 反方向不行：旧版读不了对象格式 → **降级后所有绑定都被跳过**，每个聊天都会新建会话，旧会话变成孤儿；
  旧版回写时还会把新格式整表覆盖成字符串，版本信息全丢。

修法：新版同时维护一份旧格式（放在另一个键，如 `bindings.legacy`），读时优先新键、回退旧键，降级后旧版本
仍能从 `bindings` 读到绑定；或者在发布说明里明确「降级会丢绑定」，并保证降级前先 `/reset` 全部会话。

## 审计中另外确认的问题：重启后的第一次投递绕过了「上游仍在执行」判定

严重度最高，不在原疑点清单里。已修。

`deliver()` 的忙判定有一个前置条件（`src/session/manager.ts:1674`）：

```ts
if (!force && state.sessionID && this.verifiedSessions.has(state.sessionID)) {
```

`verifiedSessions` 是「这个会话被本实例确认存在」的缓存，只有 `sessionExists()` / `resolveSession()` /
`recoverSession()` 会往里加（`:2233`、`:2055`、`:2110`）。而 `readBindings()` 恢复绑定时**不登记**
（`:587`）——恢复出来的绑定第一次进入 `deliver()` 时，`verifiedSessions` 里没有它，忙判定整段被跳过：

- `dispatch()` 直接覆盖 `state.current`（`:1736`）→ 恢复出来的轮次的 `awaitingSend`、角色、`replyAllowed` 全部丢失；
- 恢复出来的那轮随后调用 `qq_send_message` 时，发送守卫按「新轮次没发过」放行，它发完后 `awaitingSend`
  变 false → **新轮次的真实回复被守卫拒掉**（`src/tools/send-guard.ts:48`）；
- 同一个上游会话上被投了两轮（`prompts` 计数为 2）。

根因是「上游是否在执行」的判定放错了位置：它应该在唯一投递入口 `dispatch()` 之前，而不是散在
`deliver()` 的新消息分支里，并且不该依赖 `verifiedSessions` 这个与「会话是否存在」耦合的缓存。

已复现，见「复现方式」里的重启首投用例；已转 known-issues 条目。

## 回归用例

每个已确认的问题都有仓库内的回归用例：

```sh
bunx vitest run tests/session-audit.test.ts
```

用例已经翻成**期望行为**，现在断言的是修复之后的样子：

| 用例                                                       | 断言的行为                                     |
| ---------------------------------------------------------- | ---------------------------------------------- |
| 接手在途轮次后，上游还在执行时新消息不投                   | 忙判定在投递入口，重启首投不再绕过（额外发现） |
| 回拨时钟后新一轮的在途状态写得进共享表，墓碑也清得掉旧记录 | 在途记录版本单调递增（疑点 1）                 |
| 上游还在执行时，冻结的批次不会被重投                       | 忙判定排在冻结批次重试之前（疑点 9）           |
| 上游没给结论时 `/stop` 按未打断处理                        | 打断判定统一成 `=== true`（疑点 4）            |
| 上游明确说没打断时，`/stop` 与 `/reset` 结论一致           | 两处口径统一（疑点 4）                         |
| 交接状态里带轮次开始时间与历史补齐标记                     | 交接带上版本（疑点 3）                         |
| idle 结束时 `awaitingSend` 也被重置                        | 轮次结束后不留残留状态（疑点 9）               |
| `/compact` 只认上游忙不忙                                  | 判忙只认上游（疑点 5）                         |

它们只用内存存储与假的会话客户端，不读写磁盘，也不依赖仓库外的文件。

## 已有测试覆盖与缺口

已有覆盖（`tests/`）：

- `tests/session-bindings.test.ts`：两个实例共用一张绑定表、绑定丢失后按标记找回、跨目录不按标题接管、
  墓碑与解绑、失去机器锁后不再写共享状态、写锁排队。
- `tests/session-recovery.test.ts`、`tests/manager.test.ts`：轮次恢复、队列、看门狗。
- `tests/session-audit.test.ts`：审计的回归用例，已翻成**期望行为**（重启后第一次投递、时钟回拨、
  冻结批次重试、`/stop` 与 `/reset` 的打断判定、交接字段、`endTurn` 重置 `awaitingSend`、
  `/compact` 判忙）。
- `tests/send-guard.test.ts`：`/stop` 之后模型再发消息会被拦下。
- `tests/bot-lock.test.ts`：持锁者标识、锁被接管后旧持有者立刻发现。

仍未覆盖：

- 旧版本格式的降级方向（升级读旧格式已有用例，旧版本读新格式没有）；已明确不支持降级；
- 机器锁被强制抢走后的真实时序（需要两个进程 + 真实锁；用例里用改锁目录时间模拟）；
- 全局会话搜索的耗时（只做了调用次数与记录数的上界推导）。

## 未覆盖的部分

- 上游 `session.interrupt()` 在「没有可打断的执行」时到底返回什么，只按客户端类型定义推断为
  `{ interrupted: boolean }`，没有对着上游服务端实测。
- 多实例同时接管机器锁的真实竞态（需要两个进程 + 真实锁），本次只做了代码路径推导。
- `session.status` 事件在重启后是否补发、是否可靠，未实测；「重启后消息卡在队列」的方案 C 依赖这一点。
