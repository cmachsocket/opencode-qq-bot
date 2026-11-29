# 提交审计：0af32e6..HEAD

> 状态：审计完成。范围内 18 个提交（上一轮审计的修复 + 消息收集窗口 + 面板重启 + 时区 + 忽略前缀 +
> 一次调用发多条消息 + 4 次发布与 CI/文档改动），发现 2 个中危、3 个低危问题，另有 4 条提示。
> 中危 1、中危 2 与低危 3 用真实模块实测复现过，其余各条给出了可复现的代码路径与位置。
> 修复状态：中危 1、中危 2 与低危 3–5 已修并补了回归用例；提示 6–8 已补文档；
> 提示 9（会话管理专项审计）仍未做。

审计范围：`0af32e6` 之后的全部提交，直到 `4ba3a63`。

| 提交      | 内容                                           | 规模               |
| --------- | ---------------------------------------------- | ------------------ |
| `2742e3b` | 审计 `554c1c5..0af32e6` 并记录会话管理待审计项 | 2 文件 +550        |
| `0432479` | 上一轮审计发现的修复                           | 33 文件 +1574/-337 |
| `3cf61c3` | 新增消息收集窗口                               | 20 文件 +526/-11   |
| `0d24d84` | 发布 0.10.0                                    | 4 文件 +5/-5       |
| `d5a5257` | 解除发布流程里的隐私扫描阻塞                   | 3 文件 +20/-5      |
| `39da592` | 订正发布说明里的已发布版本                     | 1 文件 +1/-1       |
| `4a92d78` | 不再写已关闭的日志器，被接管的初始化提前退出   | 3 文件 +63/-9      |
| `46fd5c2` | 在 CHANGELOG 里记录日志器与接管修复            | 1 文件 +9          |
| `e22f547` | 调整 AGENTS.md 的测试要求                      | 1 文件 +2          |
| `5b17227` | 新增忽略前缀，命中即丢弃消息                   | 15 文件 +213/-29   |
| `9eefcf3` | CI 豁免尚未修补的 picomatch 公告               | 3 文件 +36/-1      |
| `4940ee9` | 时间戳按配置时区格式化                         | 15 文件 +187/-59   |
| `c6e5e94` | 把所有「总结」改为「日记」                     | 17 文件 +136/-136  |
| `3b86928` | 面板可以重启插件                               | 12 文件 +470/-17   |
| `6906866` | 发布 0.10.1                                    | 3 文件 +4/-4       |
| `3a8bbd8` | 一次工具调用发多条消息                         | 10 文件 +643/-245  |
| `b3ff6af` | 发布 0.11.0                                    | 3 文件 +4/-4       |
| `4ba3a63` | 记录 0.11.0 等待 npm 批准                      | 1 文件 +1/-1       |

变更规模：76 个文件，+4399/-819。四块主线：

- **上一轮审计的修复**：`src/panel/documents.ts`（±525）、`src/session/soul-guard.ts`（162 行，新增）、
  `src/tools/policy.ts`（±73）、`src/safe-object.ts`（48 行，新增）、`src/fs/atomic.ts`（±45）。
- **消息收集窗口**：`src/session/manager.ts`（±202）、`src/overrides.ts`（±230）、
  `web/src/routes/ChatOverridesPage.svelte`。
- **一次调用发多条**：`src/tools/qq.ts`（+500）、`src/session/prompt.ts`。
- **面板重启**：`src/restartable.ts`（74 行，新增）、`src/index.ts`（±117）、`web/src/App.svelte`（+91）。

验证基线（审计时 HEAD `4ba3a63`，工作区干净）：

- `bun run typecheck`（`tsc --noEmit` + `tsc -p tests/web/tsconfig.json`）通过，无输出。
- `bun run lint`（`eslint`）通过，无告警。
- `bun run test`（`vitest run`）53 个文件 / 1033 个用例全绿（6.71s）。

---

## 修复状态

| 编号   | 问题                                                  | 状态     | 做法                                                     |
| ------ | ----------------------------------------------------- | -------- | -------------------------------------------------------- |
| 中危 1 | 角色设定被拒后永不恢复                                | 已修复   | 内容被拒照样建监听；越界保留路径并提示重载               |
| 中危 2 | 接管后没有任何投递触发器                              | 已修复   | `adoptHandover()` 末尾对过期批次补一次 drain             |
| 低危 3 | `SoulLibrary` 的缓存上限完全失效                      | 已修复   | `#evict()` 跳过默认档继续淘汰，而不是 `break`            |
| 低危 4 | 文档锁的非 `ELOCKED` 错误直接 500                     | 已修复   | 取锁失败记警告并降级为无锁写入                           |
| 低危 5 | 面板重启丢弃收集窗口里的消息                          | 已修复   | 重启前先交出在途状态，新一代接手                         |
| 提示 6 | `config.json` 是符号链接时保存直接失败                | 已补文档 | `docs/guide/configuration.md` 的「文件格式」一节         |
| 提示 7 | 绑定表超过 512 条静默淘汰最旧                         | 已补文档 | `docs/guide/configuration.md` 的「会话与绑定」一节       |
| 提示 8 | 工具档案缺失时连发消息工具都不放行                    | 已补文档 | `docs/guide/configuration.md` 的「工具权限与配置档」一节 |
| 提示 9 | `docs/reference/known-issues.md` 的会话管理审计仍未做 | 待办     | 见文末                                                   |

本轮修复的落点：

| 编号     | 改动                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| 中危 1   | `src/session/soul.ts`（`SoulStore.load()`）、`src/session/soul-guard.ts`（路径检查结果多了 `outsideRoots`） |
| 中危 2   | `src/session/manager.ts`（`adoptHandover()`）                                                               |
| 低危 3   | `src/session/soul.ts`（`SoulLibrary.#evict()`）                                                             |
| 低危 4   | `src/panel/documents.ts`（`withDocumentLock()`）                                                            |
| 低危 5   | `src/restartable.ts`（`SetupGeneration.handover`）、`src/index.ts`（跨重启的在途状态）                      |
| 提示 6–8 | `docs/guide/configuration.md`                                                                               |

回归用例：`tests/soul.test.ts`（内容被拒后自愈、越界路径保留、缓存上限真的淘汰）、
`tests/manager.test.ts`（窗口过期立刻投递、失败批次接手后重试）、
`tests/panel-documents.test.ts`（取锁失败降级为无锁写入）、
`tests/restartable.test.ts`（重启前先交出在途状态）。

---

## 中危

### 中危 1：角色设定被拒后永远不恢复

`src/session/soul.ts:139-166`：

```ts
async load(): Promise<void> {
  const check = await checkSoulPath(target, this.options)
  if (!check.ok) {
    this.#text = ""
    if (check.missing) { … this.#watch(); return }
    this.#path = undefined                                    // ← 越界分支
    this.#logger.warn(`角色设定不可用：${check.reason}`)
    return                                                    // ← 没有监听
  }
  this.#path = check.path
  const content = await readSoulContent(check.path, this.options.secrets ?? [])
  if (content.reason) {
    this.#text = ""
    this.#logger.warn(`角色设定不可用：${content.reason}`)
    return                                                    // ← 没有监听
  }
  …
  this.#watch()
}
```

两条拒绝路径都不建文件监听。而 `reload()`（`:169`）全仓只有一个调用点——watcher 的回调（`:223`）；
`SoulLibrary.at()`（`:263-279`）又按绝对路径把 store 永久缓存。于是路径越界、或文件里出现疑似凭证时，
这个聊天从此没有角色设定，**改好文件也不会自己恢复，只能重启插件**。日志里也没有「改动后需要重载插件」
这句提示（只有「建监听失败」那条分支才有）。

实测（`/tmp/opencode/verify-soul.ts`，用真实模块）：

```
=== 场景 A：内容命中凭证 ===
store.path = /tmp/…/home/souls/default.txt
store.text = ""
日志 = warn 角色设定不可用：角色设定里含疑似凭证（private_key），已拒绝加载
改文件后 store.text = ""            ← 改成正常内容后 600ms 仍未加载
reload() 结果 = true → text = "你好，我是小明。"   ← 只有显式 reload() 才恢复
=== 场景 B：路径越界 ===
store2.path = undefined
改文件后 store2.text = ""
```

影响：人格文件里误粘私钥（很常见：从别处复制一段配置）或临时填了一个越界路径，该聊天的人格就永久失效，
且面板与日志都不会提示「重启即可恢复」。同一份人格在别的聊天里可能正常工作，排查时很容易误判。

建议：内容被拒时路径本身是合法的，照常 `#watch()`；越界时也保留 `#path`，让 `reload()` 有东西可重试；
被拒的 store 不要进 `SoulLibrary` 的缓存，或在日志里明确写「改好后需要重载插件」。

### 中危 2：接管上一实例的状态后，没有任何投递触发器

`src/session/manager.ts:1082-1139` 的 `adoptHandover()` 把上一实例的 `buffer`、`pending`、
`collectUntil` 搬进新状态，但对「收集窗口已经过期」的条目：

```ts
// manager.ts:1119
if (item.collectUntil !== undefined && item.collectUntil > Date.now()) {
  this.startCollectWindow(state, item.collectUntil)
}
```

窗口已过期时什么都不做：`state.collectUntil` 留 `undefined`、不设 timer，**也不 drain**。
方法末尾既没有 `drain()` 也没有 `syncWatchdog()`；全仓 `resumeBuffered()`（`:1922`）只由
`runWatchdog()`（`:1961`）调用，而 `syncWatchdog()` 只在 `stopTarget()`（`:1195`）与
`drain()` 的 finally（`:1622`）里被调用。`src/index.ts:507-515` 接管之后只调了 `restoreInflight()`。

结果：接管过来的消息只能等下一条 QQ 消息进来（`enqueue` → `drain`）才动。而一旦下一条消息进来，
`openCollectWindow()` 发现 `collectUntil === undefined`，会**再开一个完整的窗口**（群 60s / 私聊 10s），
把上一批一起继续压住。

实测（`/tmp/opencode/verify-collect-handover.ts`）：

```
A：开 10s 收集窗口，收到 1 条消息，导出交接
（等窗口过期）
B：adoptHandover → 接管数量 = 1，buffer = 1
    等 1.5s → 实际投递内容 = []            ← 过期的那批没有放行
B：再来一条新消息 → 重新开满 10s 窗口，两条一起压住
```

同一根因还有第二个症状：只有 `pending`（上一批投递失败）的交接项，接管后也不会重试。
实测（`/tmp/opencode/verify-handover-pending.ts`）：

```
adoptHandover → 接管数量 = 1，snapshot.pending = true
等 3s → 仍显示「待重试」，实际投递内容 = []
```

触发面：`src/instance.ts:108-110` 的 `superseded()` 在古代实例被新实例顶掉时为真，
`src/index.ts:498` 这时才会 `exportHandover()`。两个实例同时装、或 OpenCode 重新加载插件时都会走到这条路。

建议：`adoptHandover()` 末尾对每个被接管的聊天补一次收尾——`collectUntil` 已过期或未设置时清成
`undefined` 并 `void this.drain(state)`；仍在未来的才 `startCollectWindow`。再补一次 `syncWatchdog()`
作为兜底，别让「必须有新消息才动」成为唯一路径。

---

## 低危

### 低危 3：`SoulLibrary` 的缓存上限完全失效

`src/session/soul.ts:281-291`：

```ts
#evict(): void {
  while (this.#stores.size > MAX_SOUL_STORES) {
    const oldest = this.#stores.keys().next()
    if (oldest.done) break
    const store = this.#stores.get(oldest.value)
    if (store === this.#defaultStore) break      // ← 最旧的一定是默认档
    this.#stores.delete(oldest.value)
    store?.dispose()
  }
}
```

`src/index.ts:394` 启动时就 `await souls.loadDefault()`，而 `loadDefault()`（`:252-260`）把默认档
**第一个**放进 `#stores`。Map 保持插入顺序，所以每次 `#evict()` 取到的最旧键永远是默认档，
`break` 立刻生效——上限 32 从来没有生效过。

实测（`/tmp/opencode/verify-soul-evict.ts`）：启动时先 `loadDefault()`，再依次取 40 个不同角色名
（上限 32），回头再取第一个：

```
第一次的实例 === 第二次的实例 ? true      ← 最早的 store 一直留着
对照：不加载默认档时 ? false             ← 没有默认档时淘汰正常工作
```

影响：每个不同的 `(soulPath, soulName)` 组合都会常驻一个 `SoulStore` 和一个 chokidar watcher
（内存 + inotify 句柄）。数量由会话覆盖配置决定，正常不会爆，但这行 `break` 让「有上限」成了假象。

建议：`#evict()` 遇到默认档时跳过它继续找下一个，而不是终止循环；或者给默认档单独留引用、
不放进 `#stores`。

### 低危 4：文档锁的非 `ELOCKED` 错误直接变成 500

`src/panel/documents.ts:199-212` 的 `withDocumentLock()` 只有「拿不到锁」这一种情况被处理成
`{status:"busy"}`；`src/state-lock.ts` 里的 `acquireStateLock()` 只吞 `ELOCKED`，
`EACCES` / `EROFS` / 目录不可建这类错误会直接抛出，`saveChatOverrides()`（`:296`）与
`saveToolProfiles()`（`:445`）都不捕获。于是面板保存返回 500，日志里只有一句笼统的失败，
用户拿不到「为什么写不进去」，也没有「无锁写入」的降级路径——锁本来是防并发丢改动，
不应该因为锁文件建不出来就让功能完全不可用。

建议：`withDocumentLock()` 里 `try/catch` 包住取锁，非 `ELOCKED` 错误记一条 warn 后照常写入
（并发丢改动的风险远小于功能不可用），或者返回一个带可读原因的 500。

### 低危 5：从面板重启会丢掉收集窗口里的消息

`src/restartable.ts:48-52`：`restart()` 是**先 `await previous?.dispose()`，再 `start(...)`**。
而 `superseded()`（`src/instance.ts:108-110`）判断的是「`state.active` 已经换成了别的实例」，
dispose 时新一代替换还没发生，所以为 `false` → `src/index.ts:498` 的
`lease.handover(lease.superseded() ? await manager.exportHandover() : [])` 交出去的是空数组。

后果：重启瞬间还压在收集窗口里（群最多 60s、私聊最多 10s）或等待上游空闲的消息，不会被投递，
新实例也不会接管。好在这些消息留在 QQ 历史里，下一次对话 `prepareTurn()`（`manager.ts:1693`）
补历史时会带上它们，所以不会彻底失忆，但那几条消息本身不会被单独回复。

建议：面板重启时先初始化新一代替换 `state.active`，再 dispose 旧的；或者给 `RestartableSetup`
加一个显式的交接通道（`start(carry, handover)`），别依赖 `superseded()`。

---

## 提示

**提示 6：`config.json` 是符号链接时保存直接失败，文档没写。**
`src/fs/atomic.ts` 在写入前 `lstat` 目标与 `.bak`，是符号链接就抛
「拒绝写入符号链接：…（请把它换成普通文件再试）」。这是上一轮审计（
`docs/reviews/commit-audit-554c1c5.md` 低危 3）有意加的加固，但 `docs/guide/configuration.md:661` 只讲了
路径白名单里的符号链接解析，没有一句「配置文件本身不能是符号链接」。用 dotfiles 管理
`config.json` 的用户会在面板保存时撞上 500。建议在配置文档里补一行。

**提示 7：绑定表超过 512 条会静默淘汰最旧的一条。**
`src/session/manager.ts:69` 的 `MAX_BINDINGS = 512`，写回时按 `entry.at` 升序淘汰最旧的
（`:841-844`）。被淘汰的聊天下次会新建上游会话、丢掉上下文，日志里没有提示，
`docs/` 也没有写明这个上限。建议在配置或会话文档里说明。

**提示 8：工具档案缺失时，机器人连发消息的工具都没有。**
`src/tools/policy.ts:261-270` 现在是 fail-closed：找不到配置档就返回空集合，只在
`logger.warn` 里留一句「本轮不放行任何工具」。这是正确的加固方向（原来返回全部工具更糟），
但后果比想象的重——档名写错、或把 `profiles` 手工清空，机器人就完全不能回话。
建议在 `docs/` 里点明，或在面板上把「空档案」标红。

**提示 9：`docs/reference/known-issues.md` 开头那条「会话管理要单独审计」还没做。**
上一轮明确只覆盖了明显缺陷，10 条疑点（版本号时间基准、墓碑合并顺序、`/stop` 打断判定、
机器锁易主时序等）仍然挂着。本次审计的中危 2 正好落在其中「队列与状态一致性」这条上。

---

## 值得肯定的部分

- **一次调用发多条，失败语义很克制**：整批先过 `guardOutbound`（`src/tools/qq.ts:792`），任一条命中就整批不发；
  中途失败如实回「只发送了 n/m 条」，并且只在 `sent === 0` 时给 `retryable: true`，
  已发出部分绝不重试，避免重复刷屏。
- **合并转发的降级方向正确**：超过 `forwardThresholdChars`、或条数超过本轮剩余配额时，
  整批合成一条合并转发（`buildForwardNodes()` 再按 3000 字拆节点），而不是把限流错误丢给模型。
- **收集窗口的并发处理是对的**：`closeCollectWindow()` 在 `targetMutex` 内先比对
  `state.collectUntil !== deadline` 再放行（`manager.ts:1527`），旧 timer 不会误关掉新窗口；
  `resetTarget()` / `stopTarget()` / `dispose()` 都会清理 timer。
- **`RestartableSetup` 的并发语义干净**（`src/restartable.ts`）：并发重启共享同一次；
  `dispose()` 会等进行中的初始化与重启落定再卸载当前一代；`stopped` 之后不会再起新一代。
- **忽略前缀不会被空值顶掉**：`parsePrefixes()` 对「全是空白的前缀」告警并返回 `undefined`，
  会话覆盖里配了空列表也不会把全局前缀清空（`src/overrides.ts:180`）。
- **时区是真正校验过的**：`src/config/registry.ts` 宽松解析与严格 schema 两处都用
  `new Intl.DateTimeFormat("en-US", { timeZone })` 试探，`time-format.ts` 按时区缓存 formatter；
  `timezone` 没有标 `hot`，文档也写「重启生效」，口径一致。
- **CI 的依赖豁免只开一条且写了到期复核**：`bun audit … --ignore=GHSA-fc5q-39xc-vjpf`
  注释指向 `docs/reference/known-issues.md`，那里写明「2026-11-17 复核；picomatch ≥ 4.0.8 或公告撤下后移除」。
  trufflehog 也钉死在 `3.99.8`，扫描用 `--fail` 阻断。

---

## 修复顺序（本轮已按此顺序执行）

1. **中危 1**：一行改动就能自愈——内容被拒分支补 `this.#watch()`；越界分支不要清 `#path`。
   顺带把「改好后需要重载插件」补进日志。
2. **中危 2**：在 `adoptHandover()` 末尾统一收尾（过期窗口清空 + `drain()`），
   一次覆盖「窗口过期」与「只有 pending」两个症状。
3. **低危 3**：`#evict()` 把 `break` 改成「跳过默认档继续」。
4. **低危 4**：`withDocumentLock()` 捕获非 `ELOCKED` 错误，降级为无锁写入。
5. **低危 5**：给 `RestartableSetup` 加了显式的交接通道（`SetupGeneration.handover`），
   重启前把在途状态交给下一代，不再依赖 `superseded()`。
6. **提示 6/7/8**：三条都只补文档，各一行。
7. **补测试**：见上面「修复状态」里的回归用例清单。
