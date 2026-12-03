# 运行时交接方案 (b′)：把 NapCat 连接交给下一任持有者

状态：**已实现**。本文给出 (b′) 的方案、改动清单、测试点与验收标准，并记录实现结果与偏差。

## 背景

OpenCode 为每个用到的目录各加载一次插件，同一进程里因此有多个实例。工具与钩子按 location 隔离，
运行时（NapCat 连接、会话管理器）由抢到机器级锁的实例搭好后，经 `src/instance.ts` 的进程内通道
发布给同进程其它 location 复用。

持锁者换人时（同一 location 重载，或另一个 location 抢到锁），原先整个运行时重建：

- 重新连接 NapCat：重连耗时几百毫秒到数秒；
- 会话管理器重建，在途轮次靠 `exportHandover`/`adoptHandover` 搬运状态；
- 换手瞬间没有人消费消息（唤醒式重试之后已压到毫秒级，见 `known-issues.md` 的「接管延迟」）。

(b′) 只解决第一项：连接本身交给下一任持有者，其余照旧重建。

## 目标与非目标

目标：

- 同进程内持锁者换人时 NapCat 连接不断：不重连、不掉线。
- 旧持有者卸载时不关闭这条连接；新持有者接管后由它负责关闭。

非目标：

- **跨进程共享运行时**：另一个进程里的会话仍看不到 qq 工具，已在 `known-issues.md` 记录。
  在途状态与攒着的消息可以跨进程交接（走共享存储），共享运行时不行。
- **不移交会话管理器**：`src/session/manager.ts:476` 把 `Plugin.Context` 绑死在实例上（全类 23 处使用），
  移交要重指向 ctx、重新定义持久状态的 location 归属，代价远大于收益。
- **不改机器级锁的语义**：锁仍按「先 release 再 acquire」换手。

## 现状（代码事实）

| 事实                                                      | 位置                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------- |
| 客户端只依赖 NapCat 配置与日志器，不依赖 `Plugin.Context` | `src/naplink/client.ts:142-167`                                |
| 客户端在持有者的 `setup()` 里创建                         | `src/index.ts:439-446`                                         |
| 面板持有客户端指针                                        | `src/index.ts:446`（`panelRuntime.client = client`）           |
| 运行时快照里带着 `client` 实例                            | `src/index.ts:662-685`                                         |
| 各 location 的本地服务拿快照里的 `client` 注册工具        | `src/runtime/local.ts`                                         |
| 发送能力由闭包判定（捕获旧实例的锁句柄）                  | `src/index.ts:684` `canSend: () => botLock?.isHeld() ?? false` |
| 卸载时关闭连接（顺序 `napcat` 120 早于 `lock` 130）       | `src/cleanup.ts` 的 `CleanupOrder`                             |
| 同进程第二次加锁会 `ELOCKED`                              | `src/bot-lock.ts:84-123`                                       |
| 在途状态的搬运                                            | `src/index.ts` 的 `exportHandover`/`adoptHandover` 调用处      |

## 设计

### 1. 连接的所有者间接层

新增 `src/runtime/napcat-owner.ts`，owner 挂在 `src/instance.ts` 的进程内注册表里（同进程只有一个）：

```ts
export interface NapCatConnection {
  /** 关闭连接。 */
  dispose(): void
  /** 连接是否还活着；不知道时留空。 */
  readonly connected?: boolean
}

export interface NapCatOwner<T extends NapCatConnection = NapCatConnection> {
  /** 当前活着的连接：持有者手里的，或已交出等人接手的。 */
  current(): T | undefined
  /** 接手一条连接：新接手的或新建的。 */
  adopt(connection: T): void
  /** 交出连接：留着不关，等下一任接手。 */
  release(): T | undefined
  /** 彻底关闭：手里的连接与待接手的连接都关掉。 */
  dispose(): void
}
```

连接的所有权与机器级锁**分开**：锁决定「谁消费消息」，owner 决定「谁负责这条连接」。
`src/runtime/napcat-owner.ts` 只放纯实现，`src/instance.ts` 里的 `napcatOwner<T>()` 负责进程内单例。

### 2. 连接怎么换人

新持有者在 `setup()` 里搭运行时时不新建连接，而是先向 owner 要：

- owner 手上有活连接（上一任交出来的）→ 直接拿来用；
- 没有 → 新建并登记到 owner。

连接换人时运行时快照也跟着换代（新持有者发布新快照），`src/runtime/share.ts` 会先注销旧的本地注册
再按新快照注册一遍，于是工具闭包自然绑到新连接上——`src/tools/qq.ts` 与 `src/runtime/local.ts`
都不需要改。

接手前要先把上一任订阅的消息事件摘掉（`QQClient.clearSubscriptions()`），
否则上一任的回调还在消费同一条消息。

### 3. 交接协议

当前顺序是「新实例先 dispose 旧实例 → 再抢锁」，(b′) 沿用这个顺序即可，连接交接嵌在 dispose 里：

1. 新实例 `claimInstance(location)`，拿到同 location 的旧实例。
2. 新实例 dispose 旧实例；旧实例在这一步**不关连接**，而是把连接交到 owner（`owner.release()`）。
3. 新实例抢机器级锁（锁一空就被唤醒，不用等 30 秒轮询）。
4. 抢到锁后 `setup()`：向 owner 要连接，拿到就 `adopt`，没有就新建并连接。
5. owner 里没人接手的连接由兜底定时器关闭（60 秒），避免旧持有者是唯一实例时连接泄漏。

旧持有者怎么知道有没有接手方：由 `src/instance.ts` 的注册表登记「正在等锁的实例」
（`registerLockWaiter(token)` / `hasOtherLockWaiter(token)`），等锁实例非空就交出连接，否则直接关闭。
交出与关闭的判定都在 dispose 这一步完成。

### 4. 锁与连接的关系

- 机器级锁仍按「先 release 再 acquire」换手，中间有夹缝窗口，另一个进程可能抢走锁。
- (b′) 不改这一点，但连接与锁解绑后，**夹缝期内没有第二个消费者**：
  原先是旧连接已断、新连接未建，(b′) 是连接还在、只是暂时没人消费。
- `canSend` 闭包（`src/index.ts:684`）仍读本实例的锁句柄：换手后运行时快照整体换代，
  新快照里的闭包绑的是新持有者的锁句柄，锁一失效立刻拒发。

### 5. 面板

面板只由持锁者服务（`setup()` 里 `panel.start()`）。换手时旧持有者先停面板（cleanup `panel` 35），
新持有者再起；端口 7391 只有 5×500ms 重试，所以时序必须保证「旧面板先停、新面板后起」——
现有顺序（旧实例先 dispose，新实例后抢锁）天然满足。

## 改动清单

| 文件                                       | 改动                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `src/runtime/napcat-owner.ts`（新）        | owner 实现：当前连接、属主、`adopt`/`release`/`dispose`、待接管超时兜底                            |
| `src/instance.ts`                          | 注册表里加 owner 槽位与「等锁实例」登记（`napcatOwner`/`registerLockWaiter`/`hasOtherLockWaiter`） |
| `src/index.ts`                             | `setup()` 里向 owner 要连接；cleanup 的「断开 NapCat」改为交出或关闭；等锁时登记自己               |
| `src/naplink/client.ts`                    | 新增 `clearSubscriptions()`：交接时摘掉上一任订阅的消息事件                                        |
| `src/runtime/local.ts`、`src/tools/qq.ts`  | 无需改动（连接换人走运行时换代 → 重新注册）                                                        |
| `src/cleanup.ts`                           | 无需改动：交接逻辑放在既有的「断开 NapCat」一步里，不需要「可移交资源」标记                        |
| `docs/reference/known-issues.md`           | 「接管延迟」条目补一句：换手时连接不断                                                             |
| `docs/reference/security-baseline.md`      | 补一条不变量：连接属主与机器锁分离                                                                 |
| `tests/runtime-napcat-owner.test.ts`（新） | owner 行为与事件订阅交接的用例                                                                     |

## 测试计划

`tests/runtime-napcat-owner.test.ts`（9 个用例，已实现）：

- owner 为空时新建连接并登记；
- 旧持有者交出后新持有者 `adopt` 到同一条连接（用假连接断言没有重建）；
- 交出后连接还活着，没人接手时兜底定时器把它关掉；
- 有人接手后兜底定时器不再关连接；
- 彻底关闭时把手里的连接都关掉；顶掉旧连接时把旧的关掉；
- `QQClient.clearSubscriptions()` 之后不再收到消息。

未覆盖：真机验证依赖部署机上的插件重载。

两个 location 之间换手的集成用例已补在 `tests/runtime-handover.test.ts`：
用真的插件入口（`src/index.ts` 的 setup）起两个 location 的实例，
只有传输层（`@naplink/naplink`）换成进程内的假 NapLink，其余全是真代码。
覆盖的断言：

- 两个 location 共用一条 NapCat 连接与一份运行时（第二个 location 抢不到机器级锁，
  但照样按自己这一侧注册工具）；
- 持锁者卸载后另一个 location 接手，连接不重连（连接没被关，新运行时绑的还是同一条连接）；
- 换手期间运行时留在通道上，另一个 location 的工具不会凭空消失；
- 最后一个实例卸载后连接由属主关掉；
- 持锁者有在途轮次时卸载，接手方接手这一轮（假传输层投一条 @ 机器人的群消息，
  这一轮一直不结束；接手方没有另起会话、也没有重投这一轮，上下文钩子按在途轮次
  注入「你被 @ 了，必须回复。」，绑定与在途记录都指向原来那个会话）。

跨进程换手的用例也在同一个文件里：交接状态写进共享存储，删掉进程内注册表
（`globalThis.__opencodeQQBotHost__`）当作换了一个进程，只有共享存储与上游会话留在外面。
覆盖的断言：

- 跨进程换手时攒着的消息交给新进程（消息在收集窗口里，卸载时没投出去；
  新进程接手后把它投了出去；交接记录取走即删）；
- 跨进程换手后在途轮次由新进程接手（删掉在途表与绑定表后，接手只能靠交接记录本身；
  新进程没有另起会话、也没有重投这一轮，绑定与在途记录都指向原来那个会话）；
- 跨进程换手时上游已经空闲就不接那一轮（不留下假的在途状态）。

交接状态本身的单元用例在 `tests/handover-storage.test.ts`：写进去的状态由另一个实例
取走并接手、导出的状态落盘再取走内容不丢、取走即删、过期与坏记录丢掉、
上游已空闲时只留排队消息、没拿到机器锁不写。

## 风险

| 风险                     | 缓解                                                                        |
| ------------------------ | --------------------------------------------------------------------------- |
| 交接瞬间消息短暂无人消费 | **会丢**：旧持有者已摘订阅、新持有者尚未接管，OneBot 事件不在 NapCat 侧排队 |
| 旧持有者锁已失效却还在发 | `canSend` 读锁的实时状态，锁一失效立刻拒发                                  |
| 交出的连接没人接手而泄漏 | owner 兜底定时器                                                            |
| 跨进程仍不解决           | 共享运行时仍不跨进程，已在 `known-issues.md` 记录；在途状态可跨进程交接     |

## 为什么不直接做完整 (b)

(b) 还要移交会话管理器，而它绑定旧实例的 `Plugin.Context`（`src/session/manager.ts:476`），
要重指向 ctx、重新定义持久状态的 location 归属，还要给机器锁加属主转移语义
（同进程第二次 `acquire` 会 `ELOCKED`，只能继承旧句柄）。代价约是 (b′) 的四倍，
换来的只是省掉一次会话管理器重建——在途状态本来就能搬。

## 实现结果与偏差

- 落地范围与上表一致；`src/cleanup.ts` 与 `src/runtime/local.ts` 未改动。
- 偏差一：方案里写「`canSend` 改为读 owner 上的锁状态」，实现改为仍读本实例的锁句柄。
  理由：运行时快照换代后闭包本来就绑到新持有者的锁句柄，锁状态放进 owner 反而多一处状态。
- 偏差二：方案里的 `NapCatOwner` 直接以 `QQClient` 为类型，实现改成泛型
  `NapCatOwner<T extends NapCatConnection>`，`src/runtime/napcat-owner.ts` 因此不依赖 QQClient，好测。
- 偏差三：owner 的单例放在 `src/instance.ts`（进程内注册表），`src/runtime/napcat-owner.ts` 只放纯实现，
  避免注册表与属主互相依赖。
- 已知限制：共享运行时仍是两套（另一个进程的会话仍缺 qq 工具），见 `known-issues.md`。
- 补测：两个 location 之间换手的集成用例见 `tests/runtime-handover.test.ts`
  （真的插件入口，只有传输层是假的）。验收标准里的第 1、2、3 条由它覆盖；
  第 4 条（心跳失效后拒发）仍靠 `canSend` 读锁实时状态的实现与单元用例。
- 补测（跨进程）：交接状态写进共享存储（后续改为按聊天分键 `handover:<kind>:<id>`，
  见 [`per-chat-ownership-plan.md`](./per-chat-ownership-plan.md)），下一个拿到机器锁的实例
  无论在哪个进程都能取走。进程内的内存通道仍是快路径，共享存储是跨进程的那条路。

## 验收标准

1. 同进程持锁者换人后，`NapCat 已连接` 只出现一次（不重连）。
2. 换手期间始终只有一条 NapCat 连接。
3. 旧持有者卸载后连接不立刻关闭；新持有者接管后由它关闭。
4. 机器锁失效（心跳超时）后立刻拒发。
5. 现有测试全绿，新增用例覆盖上面四条。
