# 提交审计：2928969..HEAD

> 状态：审计完成。覆盖 `2928969` 之后的 **14 个提交**；发现 **0 高危、1 中危、10 低危**。全部结论在 HEAD `2cf703d`、工作区干净时复现。本轮只审计、未改动任何代码；需要修复的条目列在文末，由维护者裁定。

审计范围：`2928969927a06e4265572738741884d404d977db`（下称 2928969，即上一轮 11c6a02 审计的修复提交）之后直到 `2cf703d`。`docs/reviews/` 下的历史文档按惯例只读，不参与“陈旧引用”判定。

## 提交表

| 提交      | 内容                                                                               | 规模                |
| --------- | ---------------------------------------------------------------------------------- | ------------------- |
| `15661b2` | chore: release 2.4.0                                                               | 3 文件 +23/-9       |
| `a6c15f0` | fix: share one chat claim attempt between concurrent callers                       | 3 文件 +37/-5       |
| `080f3ec` | refactor(tools): centralize tool names and role-based tool access                  | 9 文件 +270/-39     |
| `0c24b7b` | refactor(session): split storage schema, handover and lookup out of SessionManager | 6 文件 +1328/-945   |
| `ec7ee10` | refactor: split the plugin entrypoint and the QQ tool layer                        | 30 文件 +3048/-2576 |
| `188c76e` | refactor(panel): inject runtime handles once and split the override module         | 14 文件 +381/-256   |
| `e83f6e6` | docs: record the refactoring plan and sync the affected guides                     | 9 文件 +363/-48     |
| `4f82970` | refactor(config): split the field and registry modules                             | 20 文件 +1710/-1562 |
| `ad6662a` | refactor(render): split the message rendering module                               | 10 文件 +875/-796   |
| `77cc15d` | refactor(panel): split the document and route modules                              | 17 文件 +1207/-1129 |
| `ec5d0f2` | refactor(runtime): split the runtime builder and the plugin entrypoint             | 17 文件 +1608/-923  |
| `974cd47` | refactor(tools): split the send tools into their own module                        | 14 文件 +910/-680   |
| `ebcb1d3` | chore: format the split modules and sync the affected docs                         | 15 文件 +68/-37     |
| `2cf703d` | refactor(session): split SessionManager into focused modules                       | 20 文件 +2981/-2332 |

## 变更规模

`git diff --stat 2928969..HEAD`：**148 个文件，+13294/-9822**。主线：

1. **会话层**（`0c24b7b`、`2cf703d`）：`src/session/manager.ts`（3067 行）拆成 `src/session/manager/` 13 个文件；`storage-schema.ts`、`handover.ts`、`find.ts` 从中抽出。
2. **插件入口与运行期**（`ec7ee10`、`188c76e`、`ec5d0f2`）：`src/index.ts` 1254 → 276 行，新增 `src/runtime/{bootstrap,service-lock,chat-claim,build,message-router,carry,plugin-cleanup,plugin-panel,plugin-runtime,services,session-setup,diary-setup,local-setup,proactive,media-cleanup}.ts`；`src/overrides.ts` 拆成 `core.ts` + `decision.ts`。
3. **工具层**（`080f3ec`、`974cd47`）：`src/tools/qq.ts`（1577 行）拆成 `src/tools/qq/` 18 个文件；新增 `src/tools/names.ts`；三张权限表合并为 `TOOL_MIN_ROLE`；公共发送 SDK 移到 `src/messaging/send.ts`。
4. **配置与渲染**（`4f82970`、`ad6662a`）：`src/config/fields.ts`、`src/config/registry.ts` 各拆成目录；`src/naplink/render.ts` 拆成 `src/naplink/render/` 8 个文件。
5. **面板与文档**（`77cc15d`、`e83f6e6`、`ebcb1d3`）：`src/panel/api.ts`、`documents.ts` 拆成 `routes/` 与 `documents/`；新增 `docs/reviews/refactor-plan.md` 并同步受影响指南。
6. **发布与修复**（`15661b2`、`a6c15f0`）：发布 2.4.0；给 `ChatOwnership.claim` 加“同一聊天的并发认领共用一次尝试”。

## 验证基线（审计时 HEAD `2cf703d`，工作区干净）

| 检查           | 命令                                                | 结果                                                                         |
| -------------- | --------------------------------------------------- | ---------------------------------------------------------------------------- |
| 类型检查       | `bun run typecheck`                                 | exit 0                                                                       |
| 静态检查       | `bun run lint`                                      | exit 0                                                                       |
| 单元/集成测试  | `bunx vitest run`                                   | **66 文件 / 1314 用例全绿**（7.07s）                                         |
| 生产依赖审计   | `bun run audit:prod`                                | `No vulnerabilities found`（280 包，18 个已知忽略）                          |
| 体积护栏       | `eslint.config.js:36-41`                            | 文件 500 行、函数 150 行；全仓最长 `src/diary/summary.ts` 499 行，无豁免名单 |
| 测试完整性     | `git diff --diff-filter=DR 2928969..HEAD -- tests/` | 空：无删除/改名测试；无新增 `.skip/.todo/.only`                              |
| 执行中的重定向 | `git diff 2928969..HEAD -- src/`                    | 无新增 `TODO`/`FIXME`/`XXX`                                                  |

复现用的只读脚本保存在 `/tmp/opencode/`：`verify-manager.py`、`diff-mgr.py`、`audit-panel/`、`audit-tools/`、`audit-runtime/`、`audit-config/`。

## 上游核对

- `v2.4.0` 是 annotated tag，指向 **`a6c15f0`**（不是 release 提交 `15661b2`，两者相差 5 分钟）。
- `npm view @cmach_socket/opencode-qq-bot version` → `2.4.0`；`npm view …@2.4.0 gitHead` → `a6c15f0`，即已发布产物**包含**认领并发修复。
- `package.json` 自 2928969 只改了 `version`（2.3.x → 2.4.0）；依赖与 `bun.lock` 未变。
- `git diff 15661b2..HEAD -- CHANGELOG.md` 为空；`CHANGELOG.md` 没有 `Unreleased` 段，2.4.0 段止于 2928969 的修复。
- HEAD 领先 `v2.4.0` **12 个提交**（`080f3ec`..`2cf703d`）。
- `docs/reference/` 仍引用 3 个已删除的文件路径（见低危 2）。

## 中危

### 中危 1：已发布/待发布的行为变化没有写进 CHANGELOG

**本范围引入**：`15661b2`（发布）、`a6c15f0`（认领修复）、`080f3ec`（权限收紧）。

`a6c15f0` 修的是“专用实例启动认领在途时，同聊天的并发认领会撞上自己刚建的锁、消息被丢弃”。它已被 `v2.4.0` 的 tag 与 npm 产物包含，但 `CHANGELOG.md` 的 2.4.0 段没有这一条：

```bash
git log --oneline -2 v2.4.0        # a6c15f0, 15661b2
git diff 15661b2..HEAD -- CHANGELOG.md   # 空
npm view @cmach_socket/opencode-qq-bot@2.4.0 gitHead   # a6c15f0
```

`080f3ec` 还把 `qq_send_file` 从“仅默认档 deny、自定义宽档下 member 可用”收紧为“所有档位 admin 起”，并让默认示例档多 deny 一个 `qq_user_profile_write`：

```ts
// src/tools/policy.ts:56-62
const TOOL_MIN_ROLE = [
  { pattern: "qq_diary_*", role: "owner" },
  { pattern: "qq_user_profile_write", role: "owner" },
  { pattern: "qq_collect_sticker", role: "admin" },
  { pattern: "qq_download_file", role: "admin" },
  { pattern: "qq_send_file", role: "admin" },
]
```

旧实现（`2928969:src/tools/policy.ts:51-69`）里 `qq_send_file` 只在 `ADMIN_DENY`（默认档 deny），不在 `OWNER_ONLY`/`ADMIN_ONLY`（运行期二次删除），所以会话覆盖 `profile: "admin"` 或自定义宽档时 member 仍能拿到。逐角色复刻对比（`/tmp/opencode/audit-tools/compare-policy.ts`）显示：`qq_send_file` 在 member/proactive 下由“可用”变为“拒绝”，其余工具权限不变，没有工具被放行。这一收紧与 `docs/guide/diary.md:73,103` 的描述一致，属于修复旧缺口；但 `080f3ec` 及其后 11 个提交都还没发版，CHANGELOG 也没有对应条目。

**影响**：

1. 用户看 2.4.0 的 CHANGELOG 不会知道认领并发丢消息的问题已修（也无法判断自己要不要升级）。
2. 从 `080f3ec` 起，`qq_send_file` 对 member 的实际可用性变了；升级后自定义宽档的用户会遇到“以前能发、现在不能发”，却没有任何发布说明。
3. tag 指向 `a6c15f0`，而 CHANGELOG 对应的是 `15661b2` 的树，发布内容与发布说明不是同一份事实。

**复现**：

```bash
git show v2.4.0:CHANGELOG.md | sed -n '1,40p'      # 无 a6c15f0 条目
git log --oneline v2.4.0..HEAD                     # 12 个未发布提交
bunx tsx /tmp/opencode/audit-tools/compare-policy.ts   # member 下 qq_send_file: old-only
```

**建议**：

1. 发 2.4.1（或 2.5.0），在 CHANGELOG 补两条：`Fixed` 记录并发认领不再丢消息（`a6c15f0`），`Changed` 记录 `qq_send_file` 对所有档位收紧到 admin、默认示例档的 deny 增量（`080f3ec`）。
2. 发版时保证 tag 指向的提交在 CHANGELOG 中有对应段，并跑 `bun run release:check`。
3. 保持 `docs/guide/diary.md` 的权限表与 `TOOL_MIN_ROLE` 同步（已有测试覆盖示例档，但没有断言这两份文档）。

## 低危

### 低危 1：`panel.lockHeld` 从磁盘实时校验退化为内存引用判断

**本范围引入**：`ec5d0f2`。

```ts
// 旧 src/index.ts:266
panelRuntime.lockHeld = () => serviceLock?.isHeld() ?? false
//   isHeld() = existsSync(lockPath) && readHolder(lockPath) === token

// HEAD src/index.ts:146 + src/runtime/service-lock.ts:48-51
lockHeld: () => serviceLock.held
//   get held() { return this.lock !== undefined }
```

**影响**：锁被别的进程真正接管后，旧实现立刻报 `false`；新实现要等心跳异常复核（`handleCompromised` 先等 2s 再 `onLost` 清空 `this.lock`）才变 `false`，最多约 2s 的乐观窗口。该值只被 `src/panel/status.ts:175` 读取用于 `/api/status`、SSE 展示，不参与鉴权、路由或消息消费。另外 `status.ts:175` 的 `runtime.lockHeld?.()` 中 `?.` 已多余（字段现在是必填函数）。

**复现**：两个实例争抢面板服务锁，在接管瞬间轮询 `GET /api/status`，`runtime.panel.lockHeld` 会短暂仍为 `true`。

**建议**：若该字段用于运维判断“本实例是否还该对外服务”，改为 `() => serviceLock.held && serviceLock.isHeld()`；若仅作提示，维持现状并去掉多余的 `?.`。

### 低危 2：参考文档仍引用 3 个已删除的文件路径

**本范围引入**：`974cd47`/`2cf703d` 删除了 `src/tools/qq.ts`、`src/session/manager.ts`、`src/panel/documents.ts`，但 `docs/reference/` 只更新了一部分引用。

| 文档                                  | 已失效路径               | 次数                                                   |
| ------------------------------------- | ------------------------ | ------------------------------------------------------ |
| `docs/reference/security-baseline.md` | `src/tools/qq.ts`        | 7（行 62、65、70、77、79、81、84）                     |
| `docs/reference/security-baseline.md` | `src/panel/documents.ts` | 1（不变量 26）                                         |
| `docs/reference/known-issues.md`      | `src/session/manager.ts` | 9（行 83、90、155、176、242、336、356、361、382 附近） |
| `docs/reference/known-issues.md`      | `src/tools/qq.ts`        | 2（行 90-91）                                          |

`2cf703d` 已把 `security-baseline.md` 里的 `src/session/manager.ts` 改成 `src/session/manager/`，说明同步是手工的、有遗漏。

**影响**：安全基线和已知问题文档是审计、排障的索引；指向不存在的文件会让人误以为控制点还在旧位置。

**复现**：

```bash
grep -oE 'src/[A-Za-z0-9_./-]+\.ts' docs/reference/*.md | sort -u |
  while read -r p; do [ -e "$p" ] || echo "MISSING $p"; done
# MISSING src/panel/documents.ts
# MISSING src/session/manager.ts
# MISSING src/tools/qq.ts
```

**建议**：把 `src/tools/qq.ts` → `src/tools/qq/`、`src/session/manager.ts` → `src/session/manager/`、`src/panel/documents.ts` → `src/panel/documents/`；可在 `docs.test.ts` 里加一条“文档引用的 `src/*.ts` 必须存在”的断言。

### 低危 3：工具注册顺序变化

**本范围引入**：`974cd47`（拆 `send/` 时重排）。

`src/tools/qq/index.ts:31-47` 的注册顺序与旧 `src/tools/qq.ts:730-1501` 不同：`send_sticker` 6→4、`send_file` 21→9、`favorite_list`/`collect_sticker` 4/5→10/11。

**影响**：仅影响模型看到的工具枚举顺序。`ctx.tool.transform` 按插入序返回；`/tools` 命令已 `sort()`；权限表是 glob + `Set`，与顺序无关；测试也比较排序后的集合。`QQ_TOOL_NAMES` 的类型从字面量元组变为 `readonly string[]`（`src/tools/names.ts:55`），仓库内无代码依赖字面量联合。

**复现**：对比 `git show 2928969:src/tools/qq.ts` 中 `editor.add(` 的出现顺序与 `src/tools/qq/index.ts:31-47`。

**建议**：无需修改；若希望模型看到的顺序稳定，可按 `QQ_TOOLS` 数组顺序注册。

### 低危 4：`outbound` 是人工标记，没有“标记与实际行为一致”的断言

**本范围引入**：`080f3ec`。

`src/tools/names.ts:30-60` 用 `outbound: true` 标出 8 个会发送/删除的工具，`src/tools/send-guard.ts` 据此拦截“一轮里连续调用发送工具”。当前 21 个工具与旧正则逐名比对无差异；但没有任何测试断言“标了 outbound 的工具确实会发送/删除”，也没有断言“会发送的工具都标了 outbound”。

**影响**：将来新增一个出站工具却漏标 `outbound: false` 时，守卫会静默放行。运行时自检（`src/tools/qq/index.ts:50-65`）只比较工具名集合，不比较 `outbound` 标记。

**复现**：`grep -n "outbound" src/tools/names.ts src/tools/send-guard.ts`；`tests/tools.test.ts:281-283` 只断言名字集合。

**建议**：补一条用例，列出 8 个出站工具并断言 `isOutboundTool` 为真，同时断言非出站工具为假；新增工具时强制更新该清单。

### 低危 5：示例配置与生成器输出只在 prettier 后一致

**本范围引入**：`080f3ec`。

```ts
// src/tools/policy.ts:122-124
export function toolPolicyExampleJson(): string {
  return `${JSON.stringify(defaultToolPolicy(), null, 2)}\n`
}
// src/runtime/services.ts:137-140：config.toolProfilesPath 为空时 seedContent(profilesPath, toolPolicyExampleJson())
```

检入的 `tool-profiles.example.json` 经过 prettier 排版（`allow` 数组内联），与 `JSON.stringify(..., 2)` 的原始输出**文本不同**；`seedContent` 写给用户的新文件是未 prettier 的展开格式。测试只比较解析后的 JSON（`tests/policy.test.ts:399-408`）。

**影响**：语义单一来源成立；差异只在排版，用户第一次生成的文件与仓库内示例长得不一样。

**复现**：`bunx tsx scripts/gen-tool-profiles-example.ts > /tmp/gen.json && bunx prettier /tmp/gen.json > /tmp/gen.pretty.json && diff /tmp/gen.pretty.json tool-profiles.example.json`。

**建议**：维持现状即可；若在意一致性，让生成脚本直接输出 prettier 结果，或在文档里注明示例文件经过格式化。

### 低危 6：`chat-overrides.ts` 残留一段无归属的文档注释

**本范围引入**：`77cc15d`。

```ts
// src/panel/documents/chat-overrides.ts:226-230
/**
 * 应用工具配置的改动并保存。
 *
 * 改动是稀疏的：只有请求里出现的配置档与聊天映射才会变。
 */
```

`saveToolProfiles` 已移到 `src/panel/documents/tool-profiles.ts`，这段注释留在了 `chat-overrides.ts` 末尾，后面没有声明。eslint/tsc 不报错，属噪音。

**建议**：删除这段注释。

### 低危 7：`resolveSession` 重复调用 `ensureChatDirectory`

**本范围引入**：`2cf703d`。

`src/session/manager/bindings.ts:39` 已在函数开头调用 `ensureChatDirectory(host, target)`；`:67` 的 `reuseSession` 分支又调用一次。旧实现只在 `findSessionCandidates` 内部调用一次。

**影响**：幂等、无副作用，只多一次 `stat`/`mkdir` 检查。

**复现**：`grep -n "ensureChatDirectory" src/session/manager/bindings.ts`。

**建议**：删掉 `:67` 的重复调用，或在注释里说明复用分支为何需要再确认。

### 低危 8：缺少启动顺序与清理链的快照测试

**本范围引入**：`ec7ee10`/`ec5d0f2`（搬移启动与清理代码）。

`docs/reviews/refactor-plan.md:55-56` 记录了拆分过程中发现并修掉的三处回归：媒体清理定时器丢失、`注销工具` 重复登记、`停止接管重试定时器` 漏登记。这些回归都是靠人工逐条比对“原文件的卸载步骤清单”发现的。

当前 `tests/cleanup.test.ts`、`tests/unload.test.ts` 只测 `Cleanup` 机制本身，没有断言：

1. 主清理链的 26 个步骤名称、`CleanupOrder` 与登记顺序；
2. “面板开始监听晚于运行时句柄接线完成”；
3. 专用/通用实例各自的第 25、26 步条件。

**影响**：下次再搬启动/清理代码时，同类回归仍只能靠人工发现。

**复现**：`grep -rn "清理\|cleanup" tests/cleanup.test.ts tests/unload.test.ts | head`。

**建议**：补一条“按名称+order 快照清理链”的用例；再补一条用假的 `PanelRuntime`/`setupRuntime` 断言 `panel.ensure` 的调用时机。

### 低危 9：渲染模块拆分丢了 5 处注释

**本范围引入**：`ad6662a`。

旧 `src/naplink/render.ts` 的 5 处注释在拆分后没有落点：`segments.ts:5`（forward 段补进判别联合）、`budget.ts:10`（附件预算口径）、`parts.ts:22`（直链上下文）、`message.ts:26`（语音转写失败返回空串），以及 `src/config/registry.ts:13-17` 的模块头注释（`registry/` 下没有对应说明）。另有 4 处注释被改写或移除，均不影响行为。

**影响**：无功能影响；按 AGENTS.md“代码自解释时可省略注释”，可接受。

**建议**：只在其中承担解释“为什么”的 2-3 处（forward 判别联合、预算口径）补回注释即可。

### 低危 10：`parseStoredTarget` 收紧为“id 必须是正整数”，没有迁移说明

**本范围引入**：`0c24b7b`（计划 3.1 声明为有意统一）。

```ts
// src/session/storage-schema.ts:277-284
export function parseStoredTarget(value: unknown): ChatTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as { kind?: unknown; id?: unknown }
  if (record.kind !== "group" && record.kind !== "private") return undefined
  if (typeof record.id !== "number" || !Number.isInteger(record.id) || record.id <= 0)
    return undefined
  return { kind: record.kind, id: record.id }
}
```

旧实现接受 `id = 0`、负数与小数；新实现与 `src/chat.ts` 的 `parseTargetKey` 口径统一。正常写入的 QQ 号都是正整数，所以实际影响面很小；但手工改坏或历史异常的存储条目会被**静默忽略**（绑定、在途轮次、位置记录都可能因此丢失），且没有对应测试。

**复现**：构造 `{"kind":"group","id":0}` 的绑定/交接记录，升级后 `parseStoredTarget` 返回 `undefined`，该聊天按“无绑定”处理。

**建议**：补一条用例固定“非法 id 被忽略”的行为；如需保留旧数据，在升级说明里提示。

## 核对通过的部分

- **SessionManager 最终拆分（`2cf703d`）**：以 `2cf703d^:src/session/manager.ts`（2268 行）为基准，99 个可比方法归一化后**全部一致**（`/tmp/opencode/verify-manager.py`：`比较了 99 个方法，不一致 0 个`）。`SessionManager` 门面 38 项（构造函数 + 37 个 public 方法）的名称与签名文本 diff 为空。
- **会话层从 2928969 到 HEAD 的 14 处差异**：均为机械改写——`this.`→`host.`、内联锁参数→`STATE_LOCK_RETRIES`、`parseTargetKey` + `isTargetAllowed`→`allowedTargetFromKey`、交接方法委托 `HandoverStore`。`HandoverStore.store/takeAll/takeFor` 与旧方法逐行一致；按聊天 `owned()` 的归属闸门（上一轮中危 1 的修复）完整保留；`settleHandoverState` 逐字相同。
- **面板层**：17 条业务路由 + 4 条中间件 + 静态兜底的路由表 dump **逐字节相同**，顺序一致；鉴权、CSRF、Origin、安全头的顺序与文案一致（53 例 HTTP 差分全同）；7 条聊天作用域准入路径无检查丢失；`src/panel/user-md.ts` 0 行 diff（64 KiB 上限、掩码、原子写+备份、403 语义不变）；`PanelRuntime` 10 个字段、7 个运行时句柄全部有注入点，初始化比旧版更严格（`version`/`agent`/`lockHeld` 进构造函数）。
- **工具层**：21 个工具无增删、无改名；模型可见文案多重集 diff 只有 3 处（diary 默认值常量插值、`qq_user_profile_write` 新增 owner 错误、owner 拒绝日志措辞）；`defaultToolPolicy()`、`parseToolPolicy`、角色二次收口逐角色逐档位比对无削弱；`qq_user_profile_write` 在工具层补上 owner 检查（`src/tools/qq/user.ts:76-84`）并有回归用例（`tests/tools.test.ts:1540-1549`）；`names.ts` 是注册/守卫/策略的单一来源，`isOutboundTool` 对现有 21 个工具与旧正则等价。
- **运行期**：启动副作用顺序一致（仅 `PanelRuntime` 构造点、`instanceToken` 声明点两处无副作用移动）；主清理链 26 步的名称、`CleanupOrder`、登记顺序、按角色二选一的条件全部一致；三处历史回归均已修复；`a6c15f0` 的并发认领修复完整保留，用真实模块复现“通用实例先持有 → 专用实例抢不到 → 意图续期 → 通用让路 → 专用拿到”；锁路径、心跳参数、抢/放/异常三条路径与 5 条日志文案一致；19 处 try/catch 与日志点文案零差异。
- **配置层**：75 个字段 × 14 个属性、18 个分组逐项相等；`configJsonSchema()` 深度相等；18 个运行时导出无增删；75 字段 × 45 种取值共 3375 次模糊测试 0 差异；`store.ts`、`atomic.ts`、`live.ts` 本范围未改动。
- **渲染层**：14 个常量值一致、使用点齐全；旧 `render.ts` 的 46 段代码逐字出现在新模块中；32 条用户可见字符串一致；9 类消息 + 转发/预算/helpers 行为对比 0 差异；降级内容计入单轮字节额度（代码保留 + 实测 8 张降级 10MB 图只下载 4 次）；`media.ts` 0 行 diff，文件名净化、hash 落盘、双重 hex id 校验、协议白名单未放宽。
- **overrides 拆分**：旧 `overrides.ts` 的 34 个代码块有 33 个逐字出现在 `core.ts`/`decision.ts` 中（唯一差异是 import 行），唤醒/忽略前缀/静音/主动说话/收集窗口逻辑未变。
- **命令解析**：`parseCommandInvocation` 统一了 4 处调用（`commands.ts`、`diary/command.ts`、`emoji/command.ts`），`qq-` 前缀与斜杠写法归一到同一条规则；删除的 `CommandContext.source` 字段在 2928969 已无读取点。
- **护栏与测试**：500/150 行护栏全仓生效、无豁免；测试无删除/改名/跳过；66 文件 1314 用例全绿；生产依赖审计 0 漏洞。

## 建议修复顺序

1. **中危 1**：发 2.4.1/2.5.0，补 CHANGELOG 的 `Fixed`（并发认领）与 `Changed`（`qq_send_file` 收紧、示例档 deny 增量），确认 tag 与 CHANGELOG 覆盖同一棵树。
2. **低危 2**：把 `docs/reference/` 里 3 个已删除文件路径改到新目录；顺手加一条“文档引用的 `src/*.ts` 必须存在”的测试。
3. **低危 8**：补清理链快照用例与“面板监听晚于运行时接线”用例，防止下次搬动时回归。
4. **低危 1、6、7、9**：去掉 `status.ts:175` 多余的 `?.`、删除无主注释、去掉重复 `ensureChatDirectory`、补回 2-3 处解释性注释。
5. **低危 3、4、5、10**：视维护者偏好决定是否处理；至少为 `outbound` 标记和 `parseStoredTarget` 的非法 id 行为补断言。

## 遗留风险

- 本轮是“大搬家”，等价性依赖逐方法/逐值比对与现有 1314 个用例；启动顺序、清理链、面板监听时机没有自动化快照，后续再搬动仍可能重演 `refactor-plan.md` 记录的三类回归。
- `v2.4.0` 的 tag、npm `gitHead` 与 CHANGELOG 三者覆盖的内容不完全一致；在补 CHANGELOG 之前，发布追溯只能靠 `git log`。
- `parseStoredTarget` 对非法 id 静默忽略；手工损坏或异常历史数据不会报错，只会表现为“聊天没有绑定/在途轮次”。
- `outbound` 是人工布尔标记，新增出站工具漏标时发送守卫会静默放行（运行时自检只比较名字集合）。
- `panel.lockHeld` 在心跳异常复核窗口内可能乐观地显示 `true`（≤2s，仅展示）。
- 与本轮重构无关但仍在的既有行为：专用实例**成功**认领后，若聊天锁随后被别的进程真接管，本实例不会自动重新声明意图或重试认领，只有下一条消息到达时才会再 `claim`（失败则丢弃该条）。该路径 2928969 已存在，不是本次回归，但值得单独跟踪。
