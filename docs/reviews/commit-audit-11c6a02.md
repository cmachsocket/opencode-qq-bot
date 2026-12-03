# 提交审计：11c6a02..HEAD

> 状态：审计完成。范围内 17 个提交（跨进程交接在途轮次、面板与整机锁解绑、聊天归属锁、
> 超大图片按文件接收，以及两次发版与若干 CI 修复），发现 1 个高危、4 个中危、8 个低危问题。
> 复现方式：高危 1 用 `src/runtime/chat-ownership.ts` 的真实实现跑通（输出见该条），
> 其余各条给出了可复现的代码路径与位置。
> 修复状态：本轮只做审计，**未改动任何代码**；每条给出建议做法，由维护者裁定后再落地。
> 遗留风险见文末「遗留风险」一节。

审计范围：`11c6a02` 之后的全部提交，直到 `4a6c9c9`。

| 提交      | 内容                                       | 规模               |
| --------- | ------------------------------------------ | ------------------ |
| `f2feeb5` | test: 两处 location 交接的集成用例         | 5 文件 +383/-33    |
| `7e7d67a` | fix: 让依赖审计在新增 tar 通告下保持绿     | 4 文件 +17/-7      |
| `9a0bcd0` | test: 覆盖两个 location 之间的在途轮次交接 | 4 文件 +117/-9     |
| `4ab8755` | feat: 跨进程交接在途轮次                   | 8 文件 +690/-19    |
| `fac3da0` | chore: 发版 2.2.0                          | 3 文件 +7/-3       |
| `79e09b4` | docs: 分析多 location 的锁与面板争用       | 2 文件 +340/-19    |
| `1b0f75d` | docs: 定位设备卡顿与 18:46 的换服          | 1 文件 +114/-21    |
| `c99b4ee` | fix: 把状态面板绑到整机锁                  | 17 文件 +852/-68   |
| `cd0e38a` | docs: 记录锁心跳为什么不能离开事件循环     | 1 文件 +14/-0      |
| `c701b2f` | chore: 发版 2.3.0                          | 3 文件 +45/-3      |
| `9a2f9b3` | fix(ci): 新测试用共享的面板令牌 fixture    | 2 文件 +2/-2       |
| `2dad952` | fix(ci): 把面板测试令牌排除在凭据扫描外    | 1 文件 +4/-0       |
| `d25e9b6` | fix(ci): 依赖审计忽略两条新的 tar 通告     | 2 文件 +4/-4       |
| `b0c4ed9` | feat: 每个聊天一把归属锁                   | 20 文件 +1091/-426 |
| `cfe33f2` | fix: 交接状态按聊天分键                    | 10 文件 +407/-90   |
| `2017acc` | fix: 旧格式交接写用共享状态锁串行化        | 4 文件 +124/-42    |
| `4a6c9c9` | feat: 超大图片按文件接收，模型仍能取回     | 7 文件 +412/-110   |

变更规模：46 个文件，+4381/-614。四条主线：

- **跨进程交接在途轮次**（`4ab8755`、`cfe33f2`、`2017acc`）：新增 `src/session/manager.ts` 的
  `writeHandover`/`takeHandover`，按聊天分键写进共享存储，旧宿主退回整包一条并用 `state.lock` 串行化。
- **面板与整机锁解绑**（`c99b4ee`）：新增 `src/panel/owner.ts`（进程级面板属主）、
  `src/runtime/lock-guard.ts`（心跳失效复核）、`src/panel/server.ts` 的 `PanelStoppedError` 与
  `starting|ready|unavailable|disabled` 状态机，面板只由持整机锁的实例对外服务。
- **聊天归属锁**（`b0c4ed9`）：新增 `src/runtime/chat-ownership.ts`，把「整机一把锁」改成
  「每个聊天一把锁」；每个实例各自连 NapCat、各自注册工具，消息按聊天归属过滤；
  `src/bot-lock.ts` 改名 `src/file-lock.ts`。
- **超大内容按文件接收**（`4a6c9c9`）：`src/naplink/media.ts` 引入 `MAX_RECEIVE_BYTES`（64MB）
  与内容寻址的落盘，`src/naplink/render.ts` 在超限时降级成「占位文本 + 文件 id」。

验证基线（审计时 HEAD `4a6c9c9`，工作区干净）：

- `bun run typecheck`（`tsc --noEmit` + `tsc -p tests/web/tsconfig.json`）通过，无输出。
- `bun run lint`（`eslint .`）通过，无告警。
- `bunx vitest run` 66 个文件 / 1286 个用例全绿（约 6.4s）。
- `bun run audit:prod` 通过：「No vulnerabilities found（checked 280 packages, 5 below
  --audit-level=high, 18 ignored）」。

上游核对：

- `package.json:37` 的 `--ignore` 清单正好 18 条，与 `docs/reference/known-issues.md:401-437`
  记的「18 条 high 级别的 tar 通告」一致；`7e7d67a` 与 `d25e9b6` 两次 `--ignore` 追加与
  `known-issues.md` 的条数更新是配套的，CI 与本地结果一致。
- `docs/reviews/runtime-handover-plan.md:203` 已按 `cfe33f2` 补注「后续改为按聊天分键
  `handover:<kind>:<id>`」，与 `src/session/manager.ts` 的实现一致。
- `docs/reviews/per-chat-ownership-plan.md:151` 的验收标准「两个 location 各自是某个群的专用实例时，
  各自认领自己的聊天，两个都能发消息」在「专用实例先启动」的顺序下成立（见高危 1 的另一半）。

---

## 高危

### 高危 1：专用实例认领失败后永久失去自己的聊天，且没有恢复路径

**本范围引入**（`b0c4ed9`）。把整机锁换成聊天锁之后，专用实例（location 就是某个聊天的工作区）
与兜底实例之间只靠「意图文件 + 60 秒重试」协调。意图只在**消息到达时**才会被兑现，
一旦 60 秒内没有消息落在那个聊天上，专用实例就永久失去自己的聊天。

`src/index.ts:96-97`：

```ts
const CHAT_CLAIM_ATTEMPTS = 12
const CHAT_CLAIM_RETRY_MS = 5_000
```

`src/index.ts:1114-1125`：

```ts
const claimDedicatedChat = async (target: ChatTarget): Promise<void> => {
  ownership.declareIntent(target)
  try {
    for (let attempt = 0; attempt < CHAT_CLAIM_ATTEMPTS; attempt++) {
      if (await ownership.claim(target, "dedicated")) return
      await delay(CHAT_CLAIM_RETRY_MS)
    }
    logger.warn("未能认领专属聊天", targetKey(target))
  } finally {
    ownership.clearIntent(target) // ← :1123 成功与失败都清意图
  }
}
```

兜底实例让出锁的**唯一**触发点是收到消息时，`src/index.ts:926-944`：

```ts
const scheduleMessage = (event: MessageEvent) => {
  const target = eventTarget(event)
  …
  void (async () => {
    if (ownership.hasFreshIntent(target) && chatRole === "generic") {
      await ownership.yieldToIntent(target)     // ← :933 只有这里会让出
      logger.debug(`专用实例正在接管，忽略消息：${targetKey(target)}`)
      return
    }
    if (!ownership.owns(target)) {
      const claimed = await ownership.claim(target, chatRole)
      if (!claimed) {
        logger.debug(`聊天不属于本实例，忽略消息：${targetKey(target)}`)
        return
      }
    }
```

`src/runtime/chat-ownership.ts:136-145` 的 `yieldToIntent` 也要求意图**新鲜**（`:140`），
而 `intentFresh`（`:112-120`）用的是文件 mtime，TTL 90 秒；`src/index.ts:1123` 在**认领成功之后**
也把意图删掉了。

**复现**（真实 `ChatOwnership`，只把两个实例的先后顺序换过来；脚本不落进仓库）：

```
1. 兜底实例启动，先拿到 group:100 的聊天锁（ownership.claim(group, "generic") → true）
2. 专用实例启动：declareIntent(group) → claim(group, "dedicated") 连续 12 次都返回 false
   → 60 秒后打印「未能认领专属聊天」→ clearIntent(group)
3. 60 秒内没有任何一条消息落到 group:100
4. 此后：专用实例的 ownership.owns(group) 永远是 false
```

用 `src/runtime/chat-ownership.ts` 的真实实现跑出来（间隔缩短为 0，其余逻辑不变）：

```
1. 兜底实例认领 group:100 → true
2. 专用实例认领尝试次数 → 12 成功 → false
4. 专用实例再次认领 group:100 → false
   专用实例 owns(group:100) → false
   兜底实例 owns(group:100) → true
```

第 4 步之后：

- 专用实例的 `qq_send_message` 被 `src/tools/qq.ts:452-456` 明确拒绝
  （「error: 本实例不是这个聊天的属主（这个聊天归另一个实例管），消息未发送」）。
- 专用实例的 opencode 会话永远收不到那个群的消息——消息由仍然持锁的兜底实例处理。
- 兜底实例在下一条消息到达时重新 `claim`（`:940`）成功，聊天归属再也不会回到专用实例。
- **唯一的恢复手段是重启专用实例。**

同时，两个副作用把影响放大：

1. `src/index.ts:1134` 的 `await claimDedicatedChat(dedicatedTarget)` 在插件加载路径上**阻塞最多 60 秒**，
   而面板服务锁的抢占（`:1136`）与 `ensurePanel()`（`:1140-1143`）排在它后面——认领不成功时，
   面板要晚最多 60 秒才起得来，甚至可能起不来。
2. 交接窗口内消息被**静默丢弃**：兜底实例已经让出锁、又因为意图还在而不认领
   （`src/runtime/chat-ownership.ts:157-160`），专用实例此刻还没拿到锁，两边都不处理这段时间的消息。

**建议**（择一或组合）：

1. **把意图变成持续状态而不是一次性声明**：专用实例认领失败时不删意图，改为周期性重试
   （例如每 5 秒重新 `declareIntent` + `claim`，直到成功或插件卸载），
   并把意图 TTL 调到大于重试周期。
2. **让兜底实例主动让路**：兜底实例的定时器里检查「有没有新鲜意图」，有就 `yieldToIntent`，
   而不是只在 `scheduleMessage` 里等消息触发。
3. **认领失败要走共享状态**：兜底实例即使还没收到消息，也要能从共享存储里看到
   「这个聊天有主了」的记录，从而让路（`src/index.ts:650-655` 已有类似「放回」通道）。
4. **面板与认领解耦**：`src/index.ts:1134-1143` 改成先抢服务锁、后面再认领聊天，
   面板不要排在 60 秒重试后面。
5. 补回归用例：见低危 6。

---

## 中危

### 中危 1：写交接记录的闸门是「实例级」而不是「按聊天」，非属主能覆盖别的聊天的属主记录

**本范围引入**（`b0c4ed9`，闸门改动；`cfe33f2`，改成按聊天分键）。

`src/session/manager.ts:1322-1339`：

```ts
async writeHandover(states: readonly HandoverState[]): Promise<void> {
  if (states.length === 0) return
  if (!this.writable()) return          // ← :1324 实例级闸门
  const at = Date.now()
  const scan = this.scanStorage()
  if (scan) {
    // 按聊天分键：每个聊天一条，各属主各写各的，互不覆盖。
    for (const state of states) {
      try {
        await this.ctx.storage.set(handoverKey(state.target), {
          at,
          state: toStoredState(state),
        } as unknown as StoredJson)
```

闸门 `writable()` 的判据是「本实例**至少**持有一个聊天」，`src/index.ts:605`：

```ts
() => ownership.hasOwnedChat(),
```

`src/session/manager.ts:952-960`：

```ts
private writable(): boolean {
  if (this.canWrite?.() ?? true) return true
  if (!this.writeBlocked) {
    this.writeBlocked = true
    this.logger.warn("已失去机器人连接锁，不再写共享会话状态")
  }
  return false
}
```

于是 `writeHandover` 会把**内存里所有聊天**（包括本实例已经不属主的那些）的在途状态
写进 `handover:<kind>:<id>`。而 `takeHandover` 是「取走即删」（见
`docs/reference/known-issues.md:145`），所以这是一次 **last-writer-wins 的覆盖**：
一个聊天真正的属主刚写好的在途记录，会被一个已经不属主它的实例覆盖掉。

`src/index.ts:650-655` 是这条路径的主要触发点：

```ts
if (rest.length > 0) {
  publishHandover(rest)
  await manager.writeHandover(rest) // ← :654 认领不到的聊天的状态写回共享存储
}
```

**影响**：

- 认领不到聊方的实例把自己的在途状态写进共享存储；如果真正的属主也在写，
  谁后写谁赢——**在途轮次可能被换掉**，接手的实例拿到的是另一轮的状态。
- 文档承诺与实现不符：`docs/reference/known-issues.md:146` 写的是
  「只有持有聊天的实例写这份记录：没有属主还写会把接管者刚建的状态盖掉」，
  但代码只保证「本实例至少持有一个聊天」。

**建议**：

1. `writeHandover` 的闸门改成按聊天判定：逐条状态检查 `ownership.owns(state.target)`，
   只有仍然属主的聊天才写（或至少不覆盖别的属主已经写过的记录——写之前先读一次键，
   比 `at` 新的就跳过）。
2. `writable()` 的语义拆成两个：`canWrite`（实例还能不能写共享状态）与
   `canWriteChat(target)`（这个聊天还归不归本实例管），后者才用于交接记录。
3. 补一条用例：两个聊天、两个属主，交叉卸载，断言各自的 `handover:<kind>:<id>` 不互相覆盖。

---

### 中危 2：让出聊天后会话管理器不知情，那个聊天的在途状态在卸载时被写出去

**本范围引入**（`b0c4ed9`）。

`src/runtime/chat-ownership.ts:136-145` 的让路路径只回调了 `onLost`：

```ts
async yieldToIntent(target: ChatTarget): Promise<boolean> {
  const key = targetKey(target)
  const entry = this.locks.get(key)
  if (!entry) return false
  if (!this.intentFresh(target)) return false
  this.logger.info(`专用实例正在接管，让出聊天：${target.kind}-${target.id}`)
  await this.release(target)
  this.onLost?.(target)
  return true
}
```

会话管理器（`src/session/manager.ts`）完全不知道这件事：它仍然持有那个聊天的会话绑定、
在途轮次与攒着的消息。消息侧靠 `ownership.owns(target)` 挡住了继续处理，
但**状态侧没有挡**——`src/index.ts:613-626` 的清理步骤「交接在途状态」（`CleanupOrder.handover` = 10，
排在释放聊天锁的 `CleanupOrder.lock` = 130 之前）会把内存里**所有**聊天的在途状态导出来写进共享存储：

```ts
cleanup.add(
  "交接在途状态",
  async () => {
    const states = await manager.exportHandover()
    if (lease.superseded()) lease.handover(states)
    else publishHandover(states)
    await manager.writeHandover(states)
  },
  CleanupOrder.handover,
)
```

**影响**：

- 兜底实例让出聊天后，那个聊天的在途轮次仍留在它的内存里；卸载时它把这条记录写进
  `handover:<kind>:<id>`，**盖掉新属主刚写的同一条键**（`takeHandover` 取走即删）。
- 让路到卸载之间，这个聊天在兜底实例的会话管理器里还是「活的」：占用着绑定，
  也可能被 `restoreInflight` 之类的路径当成自己的在途轮次。
- 交接消息本身也会重复：新属主从共享存储取走了状态，兜底实例又把它写回去一次。

**建议**：

1. 让路时通知会话管理器：给 `ChatOwnership` 的 `onLost` 增加目标聊天参数，
   由 `src/index.ts` 传给 `manager`，让它把那个聊天的在途状态**立刻**写进共享存储
   （而不是等到卸载），并从内存里摘掉。
2. 或者反过来：`writeHandover` 改成只写「仍属主」的聊天（中危 1 的建议 1），
   这样让出的聊天不会被写回。
3. 补一条用例：兜底实例持有一个有在途轮次的聊天 → 让路 → 新属主接手 →
   断言共享存储里只有一份记录、且是新属主的那份。

---

### 中危 3：降级（超限）图片与文件不计入单轮字节额度，单轮可落盘 768MB

**本范围引入**（`4a6c9c9`）。

`src/naplink/render.ts:393-417`：

```ts
async function renderImage(
  ctx: RenderContext,
  segment: MessageSegment,
  budget: PromptBudget,
): Promise<{ text: string; file?: PromptFile }> {
  const placeholder = imagePlaceholder(segment)
  if (!reserveImage(budget)) return { text: placeholder }      // ← :400 只记数量
  …
  const received = await ctx.media.receiveImage(url)
  if (received.status === "image") {
    if (!settleImage(budget, received.file)) return { text: placeholder }  // ← :407 记字节
    return { text: placeholder, file: received.file }
  }
  if (received.status === "file") {
    const id = received.file.id?.slice(0, 16) ?? ""
    return {
      text: `${placeholder}${degradedHint(`图片过大，已按文件接收：${received.bytes} 字节`, id)}`,
    }                                                       // ← :410-415 直接返回，没有 settleImage
  }
```

文件（文档）走同一套逻辑，`src/naplink/render.ts:438` 的 `reserveFile` 只记数量，
降级分支（`:439-449`）在 `settleFile`（`:469`）之前就返回了。

也就是说：**降级的那一份内容既不占单轮字节额度，也不作为附件交出去**——
它只是被写进了磁盘。额度常量是 `MAX_PROMPT_IMAGE_BYTES`（32MB，`src/naplink/render.ts:38`）、
`MAX_PROMPT_FILE_BYTES`（32MB，`:42`）、`MAX_PROMPT_IMAGES`（8，`:36`）、`MAX_PROMPT_FILES`（4，`:40`）；
单份降级内容的大小落在 `MAX_IMAGE_BYTES`（20MB，`src/naplink/media.ts:15`）与
`MAX_RECEIVE_BYTES`（64MB，`:24`）之间。

**影响**：

- 一条消息里 8 张超限图片 + 4 个超限文件，可以拉起 8×64MB + 4×64MB ≈ **768MB** 的下载与落盘，
  而文档承诺的是「单轮图片字节总量 32MB / 单轮文件字节总量 32MB」。
- 磁盘占用不受单轮额度约束，`src/naplink/media.ts:388-409` 的清理只按 7 天 TTL 回收。
- 文档与实现不符：`docs/guide/configuration.md:757`「单轮图片字节总量 32MB | 按原始字节计算，
  超出部分只保留占位文本」、`:760` 同理、`:766-771` 的正文也这么说。

**建议**：

1. 降级分支也调用 `settleImage`/`settleFile`（把字节记进 `budget.imageBytes`/`budget.fileBytes`），
   让单轮额度覆盖「落盘但没交出去」的内容；超额的部分就不落盘。
2. 或者给降级内容单独设一条更小的单轮预算（例如 8MB），并在 `docs/guide/configuration.md`
   的表里写清楚「超限内容按文件接收时仍占用单轮接收额度」。
3. 补一条用例：一条消息带 N 张降级图片，断言 `budget.imageBytes` 被记账
   （当前 `tests/render.test.ts:320-341` 只断言媒体层返回 `status === "file"`，
   `:344-368` 的 `limitFiles` 只断言数量，从不断言字节记账）。

---

### 中危 4：四个改变行为的提交既没有进 CHANGELOG，也没有发版

**本范围引入**（`b0c4ed9`、`cfe33f2`、`2017acc`、`4a6c9c9`）。

`git log --name-only 11c6a02..HEAD -- CHANGELOG.md` 显示：范围内 17 个提交里，
**只有这 4 个没动 `CHANGELOG.md`**（连测试提交与 CI 修复提交都动了）。

`CHANGELOG.md:1-5` 的最新一段仍是 `## [2.3.0] - 2026-12-03`（对应发版提交 `c701b2f`），
`package.json:3` 仍是 `"version": "2.3.0"`。也就是说下面四项**已进主干但没有任何发布留痕**：

| 提交      | 行为变化                                                           |
| --------- | ------------------------------------------------------------------ |
| `b0c4ed9` | 整机锁 → 聊天锁；每实例各自连 NapCat、各自注册工具；消息按归属分发 |
| `cfe33f2` | 交接记录从整包一条改成按聊天分键                                   |
| `2017acc` | 旧宿主没有 `storage.scan` 时用共享写锁串行化整包写                 |
| `4a6c9c9` | 入站图片/文件上限放宽到 20MB/64MB，超限按文件落盘                  |

按 `docs/guide/release.md:11-15` 的版本策略，工具行为不兼容属破坏性变更，
归属模型变化更接近 major；`docs/guide/release.md:3-5` 的流程是「改版本号 → 写 CHANGELOG →
提交 → 打 tag」，`## [x.y.z]` 段会原样成为 GitHub Release 正文。

**影响**：

- 2.3.0 的 tarball 里**没有**聊天归属锁与超大图片按文件接收；按 tag 装的用户拿到的行为
  与主干不一致。
- 发布记录缺四条，用户从 CHANGELOG 看不出「整机锁」已经变成「聊天锁」这种不兼容变化。
- `docs/README.md:33` 写着「结论已经落进代码、测试与 `CHANGELOG.md`」，而
  `docs/reviews/per-chat-ownership-plan.md:3` 自己写的是「已实现（2.3.0 之后，未发布）」——
  两处口径不一致。

**建议**：

1. 发一个 2.4.0（聊天锁 + 交接分键 + 超大文件）或 3.0.0（归属模型不兼容），
   把这四条写进 CHANGELOG 的 `## [x.y.z]` 段。
2. `docs/README.md:33` 那句话改成「结论已经落进代码与测试；发布状态见各方案的留痕」，
   或者等发版之后再改回原句。

---

## 低危

### 低危 1：base64 与 data URL 的上限从 5MB/20MB 抬到 64MB，且解码之后才检查

**本范围引入**（`4a6c9c9`）。

旧代码（`git show 4a6c9c9^:src/naplink/media.ts`）里上限是**解码时**生效的：
`decodeBase64Bytes(value, maxBytes = MAX_IMAGE_BYTES)`（5MB）、`parseDataUrl(uri, maxBytes)`
配 `readRaw(url, MAX_DOCUMENT_BYTES)`（20MB）。

新代码把上限参数去掉了：

- `src/naplink/media.ts:145-148`：`decodeBase64Bytes(value)` —— 没有上限参数。
- `src/naplink/media.ts:200-207`：`parseDataUrl(uri)` —— 没有上限参数。
- `src/naplink/media.ts:310-334`：检查挪到**完整解码之后**：

```ts
if (url.startsWith("base64://")) {
  const bytes = decodeBase64Bytes(url.slice("base64://".length))
  …
  if (bytes.byteLength > MAX_RECEIVE_BYTES) {
    this.logger.warn(`base64 内容超过接收上限 bytes=${bytes.byteLength}`)
    return undefined
  }
```

**影响**：

- 一条消息里的 base64 / data URL 内容，实际能进到 64MB（原来是 5MB 图片 / 20MB 文件），
  超出部分才被拒。HTTP 路径仍然流式限制（`src/naplink/media.ts:347-351` 的 `maxBytes`），
  所以只有内联 base64 这条路被放宽。
- 拒绝发生在解码之后，峰值内存占用是解码后的完整 buffer；旧代码也是先解码再比大小，
  所以这不是新增的无界分配，只是允许的尺寸变大了。

**建议**：把上限参数加回去：base64 图片按 `MAX_IMAGE_BYTES`、data URL 文档按
`MAX_DOCUMENT_BYTES` 预检（按字符串长度先粗筛，避免完整解码），只有走「按文件接收」的路
才放宽到 `MAX_RECEIVE_BYTES`；并在 `docs/guide/configuration.md` 的表里把这条区分写清楚。

---

### 低危 2：「机器级锁」的口径大面积过期，其中日志与实际行为相反

**本范围引入**（`b0c4ed9` 改了语义，`c99b4ee` 改了面板绑定）。

整机锁在 `b0c4ed9` 之后只剩一个作用：**决定谁对外服务 7391 面板**
（`src/file-lock.ts:45-53`）：

```ts
export function serviceLockPath(): string {
  return path.join(os.tmpdir(), "opencode-qq-bot.lock")
}
```

而代码、注释与文档里大量地方仍然按旧语义描述它：

| 位置                                     | 现在的内容                                                                | 实际                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/runtime/lock-guard.ts:48`           | 「机器级锁心跳异常，正在复核归属」                                        | 面板服务锁                                                                                    |
| `src/runtime/lock-guard.ts:53`           | 「机器级锁心跳误报：锁未易主，交还锁后重新认领」                          | 同上                                                                                          |
| `src/runtime/lock-guard.ts:56`           | **「机器人连接锁失效，停止接收 QQ 消息」**                                | **并不会停止收消息**——`onLost` 只重置服务锁并通知同进程实例                                   |
| `src/runtime/lock-guard.ts:60`           | 「已让出状态面板 / 机器级锁不再归本实例所有」                             | 只让出面板                                                                                    |
| `src/session/manager.ts:956`             | 「已失去机器人连接锁，不再写共享会话状态」                                | 判据是 `ownership.hasOwnedChat()`                                                             |
| `docs/reference/security-baseline.md:52` | 「机器级锁 \| 工作目录旁的锁文件 \| 同一台机器只允许一个实例消费 NapCat」 | 锁在 `os.tmpdir()`，且允许同机多条 NapCat 连接；聊天锁目录 `<home>/state/chats/` 也没进这张表 |
| `docs/guide/panel.md:282`                | 「只有**持有机器级锁**的实例才会起」                                      | 面板服务锁                                                                                    |
| `docs/guide/configuration.md:95`         | 同上                                                                      | 同上                                                                                          |

另外 `docs/reference/known-issues.md:100-171` 的「另一个 opencode 进程里的会话看不到 `qq_*` 工具（未修）」
整节仍是旧根因（「NapCat 连接由抢到机器级锁的那个进程持有」、`:171` 还列着 `src/bot-lock.ts`：机器级锁，
而该文件已在 `b0c4ed9` 改名为 `src/file-lock.ts`）。`b0c4ed9` 之后每个实例各自注册工具、各自连 NapCat，
这条「未修」实际上已经不再成立——至少描述已经失效。

代码注释里同样过期的还有：`src/cleanup.ts:7`、`src/unload.ts:4-6`、`src/instance.ts:73,187,214-216,230,253`、
`src/runtime/local.ts:6,64,172`、`src/runtime/share.ts:5`、`src/runtime/napcat-owner.ts:4`、
`src/panel/owner.ts:10`、`src/panel/runtime.ts:36`、`src/panel/status.ts:39`、
`src/index.ts:235,361,456`。

**影响**：最要紧的是 `src/runtime/lock-guard.ts:56`——日志字面写「停止接收 QQ 消息」，
但 `onLost` 并不停收消息，运维照字面读会得到相反结论。其余是术语漂移，会让后来的人
按「整机只有一条 NapCat 连接」去推理多实例行为。

**建议**：

1. `src/runtime/lock-guard.ts` 的日志改成「面板服务锁」口径，`:56` 改成
   「面板服务锁失效，让出状态面板」之类**与实际行为一致**的措辞。
2. `src/session/manager.ts:956` 的告警改成「已不再持有聊天归属，不再写共享会话状态」。
3. 文档三处（`security-baseline.md:52`、`panel.md:282`、`configuration.md:95`）改成「面板服务锁」，
   并把聊天锁目录 `<home>/state/chats/` 补进 `security-baseline.md` 的本机落盘表。
4. `docs/reference/known-issues.md` 那条「未修」改成「已修（`b0c4ed9`）」并说明现在的行为。
5. 注释里成片的「机器级锁」一并顺一遍（不必一次改完，但 `lock-guard.ts` 与 `manager.ts:956` 优先）。

---

### 低危 3：`chatTargetForWorkspace` 不做路径归一化，非规范路径会让专用实例退化成兜底实例

**本范围引入**（`b0c4ed9`）。

`src/workspace.ts:32-39`：

```ts
export function chatTargetForWorkspace(home: string, directory: string): ChatTarget | undefined {
  const prefix = join(home, "chats") + sep
  if (!directory.startsWith(prefix)) return undefined
  const rest = directory.slice(prefix.length)
  const [name, child] = rest.split(sep)
  if (!name || child !== "workspace") return undefined
  return parseTargetKey(name.replace("-", ":"))
}
```

三个薄弱点：

1. `startsWith` 是**裸前缀比较**，没有把 `directory` 归一化。`directory` 结尾多一个 `/`、
   或 `home` 本身是软链接/相对路径时，前缀就匹配不上。
2. `rest.split(sep)` 必须正好是 `["<name>", "workspace"]`；多一层目录（`workspace/` 之后的子目录）
   会被 `split` 切出第三个元素，而这里只解构前两个，**多出来的部分被静默丢弃**。
3. `name.replace("-", ":")` 只替换**第一个**连字符；`group-1-2` 会变成 `group:1-2`，
   再交给 `parseTargetKey`（`src/chat.ts`，只接受 `group:<整数>`）解析失败 → `undefined`。

**影响**：返回 `undefined` 时，实例的 `chatRole` 变成 `"generic"`
（`src/index.ts` 的 `dedicatedTarget ? "dedicated" : "generic"`），
于是它永远不会认领自己的聊天，只能等别的实例腾手——与高危 1 的后果同类，但入口更隐蔽、
没有任何日志提示。

**建议**：用 `path.resolve` + `path.relative` 归一化后再比较前缀；
`split` 后要求**恰好**两段；`name` 用 `lastIndexOf("-")` 切前缀与数字部分，
解析失败时打一条 warn 日志。

---

### 低危 4：锁目录与持锁者令牌文件的创建权限没有收紧

**本范围引入**（`b0c4ed9`，新增聊天锁目录）。

`src/file-lock.ts:88-90`：

```ts
try {
  // 锁目录的上级可能还不存在（聊天锁放在 <home>/state/chats 下）：先建出来。
  mkdirSync(path.dirname(lockPath), { recursive: true })
```

`src/runtime/chat-ownership.ts:102` 同样没有 mode；持锁者令牌文件
`src/file-lock.ts:64-70`：

```ts
function writeHolder(lockPath: string, token: string): void {
  const target = fileLockHolderPath(lockPath)
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, token, "utf8") // ← 默认 0644
  renameSync(temp, target)
}
```

**缓解**：`<home>/state` 由 `src/home.ts:26,36-39` 以 `0o700` 创建（`BASE_DIRS` 含 `"state"`），
聊天锁目录与令牌文件都在这个 0700 父目录之下，实际不可被其它用户读取。

**影响**：权限本身不构成越权读取（父目录 0700 挡住了），但落盘时依赖 umask 默认值，
在 umask 宽松的机器上中间态文件会是 0644；`<home>` 本身若在共享目录，仍是纵深防御的缺口。

**建议**：`mkdirSync(..., { recursive: true, mode: 0o700 })`；
令牌文件 `writeFileSync(temp, token, { encoding: "utf8", mode: 0o600 })`。

---

### 低危 5：`claim()` 命中已有条目时只读 `isHeld()`，锁丢了也不会重新抢

**本范围引入**（`b0c4ed9`）。

`src/runtime/chat-ownership.ts:153-160`：

```ts
async claim(target: ChatTarget, role: ChatRole): Promise<boolean> {
  const key = targetKey(target)
  const existing = this.locks.get(key)
  if (existing) return existing.lock.isHeld()      // ← :156
  if (role === "generic" && this.intentFresh(target)) {
```

条目还在、但底层锁已经易主（心跳误报交还、进程被杀后被别人接管）时，
这里只返回 `false`，**不会重新走 `acquireFileLock`**。条目要等 `handleCompromised`
（`:182-196`）把它删掉才会重新认领。

**影响**：窗口取决于 `handleCompromised` 是否被触发。若心跳停了但回调没来（例如进程被 `SIGKILL`，
自然不会有回调；下一次启动的实例看到的是**文件系统上的旧锁目录**，靠 `LOCK_STALE_MS` 300 秒过期），
这段时间内本实例既不认领也不释放。

**建议**：`existing` 分支里 `isHeld()` 为 false 时，先 `this.locks.delete(key)` 再继续往下抢锁，
让认领有恢复路径。

---

### 低危 6：测试缺口——缺「兜底实例先持有 → 专用实例后启动」的竞态用例，也缺字节记账的断言

**本范围引入**（`b0c4ed9`、`4a6c9c9`）。

`tests/runtime-handover.test.ts:421-459`「每个聊天一个专用实例：各自认领，各自能发」只覆盖
**专用实例先启动、聊天无人持有**的顺序。两个用例都断言「各自认领成功」，
但没有覆盖真正的竞态：**兜底实例已经持有那个聊天时，专用实例后启动**——也就是高危 1 的复现路径。

`tests/render.test.ts:320-341` 只断言媒体层返回 `status === "file"`；
`:344-368` 的 `limitFiles` 用例只断言数量，**没有任何用例断言降级内容是否计入
`budget.imageBytes` / `budget.fileBytes`**——中危 3 因此不会被测试挡住。

另外用例文案还停留在旧口径：`tests/runtime-handover.test.ts:363` 的注释、`:681` 的 describe
标题「面板跟着机器级锁换手」、`:725`/`:740` 的用例标题都写「机器级锁」，
与现在的「面板服务锁」不符。

**建议**：

1. 补一条用例：兜底实例先持锁 → 专用实例启动 → 断言专用实例最终能拿到锁（或按裁定后的设计断言
   「拿不到时必须有恢复路径」）。
2. 补一条用例：降级图片/文件是否计入单轮字节额度。
3. 把 `tests/runtime-handover.test.ts` 里「机器级锁」的字样改成「面板服务锁」。

---

### 低危 7：测试令牌与凭据扫描的两次修补，说明新测试沿用了实例级令牌

**本范围引入**（`9a2f9b3`、`2dad952`）。

`9a2f9b3` 把两个新测试里的面板令牌换成共享 fixture（`panel-token-for-tests`），
`2dad952` 在 `scripts/trufflehog.yml` 里把 `panel-owner-token-for-tests` 与 `handover-panel-token`
加进白名单，理由是这两个历史令牌已经在 git 历史里、删不掉。

**影响**：功能上没有问题（两个令牌都是测试用假值），
但这条路径说明**新写的测试会各自造令牌**——只要有人再写一个面板测试，
就会再产生一个需要进白名单的令牌，白名单会持续增长。

**建议**：在 `tests/` 里放一个统一的测试令牌来源（例如 `tests/fixtures/panel-token.ts`），
新测试一律从那里取；`scripts/trufflehog.yml` 的白名单只保留历史上那两个，并注明「历史遗留，不再新增」。

---

### 低危 8：服务锁仍落在 `os.tmpdir()`，多用户机器上可以被别人预建抢占

**本范围引入**：`b0c4ed9` 改了锁的**语义**（只管面板），但**路径没变**
（`src/file-lock.ts:51-53` 的 `os.tmpdir()/opencode-qq-bot.lock`，与
`git show 11c6a02:src/bot-lock.ts` 的旧机器锁路径一致）。列出来是因为语义变了之后影响面变了。

**影响**：`/tmp` 是共享目录。别的用户先 `mkdir /tmp/opencode-qq-bot.lock` 就能占住这个名字，
本机实例抢锁失败 → 面板永远起不来（`src/index.ts:1136-1143` 的 `claimed` 为 false 时直接跳过
`ensurePanel()`）。日志里只有「抢占面板服务锁失败」。

**建议**：服务锁挪到 `<home>/state/service.lock`（`<home>` 是 0700 的），
或继续放 tmpdir 但用 `os.tmpdir()` 之外的用户级目录（`XDG_RUNTIME_DIR`）；
同时在 `docs/reference/security-baseline.md` 的本机落盘表里补上这条路径。

---

## 核对通过的部分

- **交接记录的按聊天分键**（`cfe33f2`）：`handover:<kind>:<id>` 一条一个聊天，
  取走即删、5 分钟过期（`HANDOVER_TTL_MS`），`tests/handover-storage.test.ts` 覆盖了
  写入/取走/取走即删/过期丢弃/格式不对丢弃/上游空闲丢弃那一轮/不同聊天互不覆盖/
  取走只影响被接手的聊天/旧整包格式仍能接手/按聊天分键优先——与实现一致。
- **旧宿主的并发写**（`2017acc`）：`src/session/manager.ts` 的 `withStateLock` 用
  `state.lock`（`<home>/state.lock`，`src/home.ts`）把整包读-改-写串行化，
  锁内**再查一次** `writable()`（`src/session/manager.ts:1345` 附近），避免等锁期间失去属主还写。
  `tests/handover-storage.test.ts` 有对应用例。
- **清理顺序**（`src/cleanup.ts:9-28`）：`handover` = 10 排在 `lock` = 130 之前，
  交接记录不会因为「先放锁后写」被吞掉。
- **面板状态机**（`c99b4ee`）：`src/panel/server.ts` 的 `PanelStoppedError` +
  `starting|ready|unavailable|disabled`、`src/panel/status.ts` 的 `panelState`/`panelReason`/`lockHeld`、
  `web/src/routes/StatusPage.svelte` 与 `web/src/lib/types.ts` 的字段是一一对应的。
- **媒体定位无穿越风险**（`4a6c9c9`）：`src/naplink/media.ts:287-308` 的 `locate` 只接受
  `/^[0-9a-f]{8,64}$/` 的 id，且要求在媒体目录里唯一前缀匹配，
  `qq_download_file` 拿不到目录外的路径。
- **落盘文件的权限与命名**（`4a6c9c9`）：`src/naplink/media.ts:362-386` 的 `storeBytes`
  用内容 sha256 命名、模式 0o600、内容寻址（已存在就不重复写）。
- **下载安全**（`4a6c9c9`）：HTTP 路径仍然走 `maxBytes: MAX_RECEIVE_BYTES` 的流式限制、
  15 秒超时、拒绝重定向、拒绝本机与内网地址（`docs/guide/configuration.md:772` 的描述与实现一致）。
- **CI 与依赖审计**：`7e7d67a`/`d25e9b6` 的 `--ignore` 追加与 `known-issues.md` 的条数更新配套，
  `package.json:37` 的 18 条与文档记的 18 条一致，`bun run audit:prod` 通过；
  `2dad952` 的白名单是必要的（历史令牌删不掉）。
- **发版提交**：`fac3da0`（2.2.0）与 `c701b2f`（2.3.0）都按 `docs/guide/release.md` 的流程
  改了 `package.json` 的版本号、写了 `CHANGELOG.md` 的 `## [x.y.z]` 段、更新了发版说明。

---

## 建议修复顺序

1. **高危 1**：让「专用实例认领」有恢复路径（意图持续化 / 兜底实例主动让路），
   并把面板服务锁的抢占从认领重试后面挪出来。
2. **中危 1 + 中危 2**：把交接记录的写入闸门改成**按聊天**判定，
   并在让路时把在途状态立刻交出去（或者干脆不写不再属主的聊天）。
3. **中危 3**：降级内容计入单轮字节额度（或单列一条更小的降级预算），并同步
   `docs/guide/configuration.md` 的表。
4. **中危 4**：发版 2.4.0 或 3.0.0，把这四条写进 CHANGELOG。
5. **低危 6**：先补两条用例（认领竞态、降级字节记账），再动实现。
6. **低危 2**：`src/runtime/lock-guard.ts` 与 `src/session/manager.ts:956` 的日志改口径，
   然后是 `security-baseline.md:52`、`panel.md:282`、`configuration.md:95` 三处文档。
7. **低危 1 / 3 / 4 / 5**：base64 预检上限、`chatTargetForWorkspace` 归一化、
   锁目录与令牌文件的权限、`claim()` 的重新认领分支。
8. **低危 7 / 8**：统一测试令牌来源；服务锁挪到 `<home>/state/`。

修完后把这份文档的「修复状态」补上，并按仓库约定补 `CHANGELOG.md`。

---

## 遗留风险

- **专用实例可能永久失去自己的聊天**（高危 1）：本轮只做审计。
  在它被修掉之前，只要「兜底实例先持有某个聊天 + 60 秒内该聊天没有消息」这条路径成立，
  专用实例就既发不出去也收不到；恢复只能靠重启该实例。
- **交接窗口内消息被静默丢弃**（高危 1 的副作用）：兜底实例让出锁到专用实例拿到锁之间，
  两边都不处理那个聊天的消息。窗口长度取决于专用实例的认领延迟（最多一个 5 秒周期）。
- **交接记录可能被覆盖**（中危 1、中危 2）：`takeHandover` 是取走即删，
  而写侧只保证「本实例至少持有一个聊天」，多属主并存时仍是 last-writer-wins。
- **单轮落盘量不受额度约束**（中危 3）：一条消息可以拉起几百 MB 的下载与落盘，
  清理只靠 7 天 TTL。
- **内联 base64 的实际上限是 64MB**（低危 1）：解码之后才检查，
  峰值内存占用是完整解码后的 buffer。
- **服务锁名可被同机其它用户抢占**（低危 8）：多用户机器上 `/tmp/opencode-qq-bot.lock` 是共享名字，
  被抢占后面板起不来；这是本范围之前就有的路径，但语义变了之后影响从「整机消息消费」缩到「面板」。
- **本次审计没有覆盖**：面板前端的鉴权与 XSS、NapCat 连接自身的稳定性、
  宿主（opencode）在 `storage.scan` 之外的存储行为、`docs/guide/` 里除上述三处以外的用户手册一致性。
- **本轮只做审计，未改动任何代码**；`bun run typecheck`、`bun run lint`、`bunx vitest run`、
  `bun run audit:prod` 在审计时均通过。
