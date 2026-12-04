# 架构重构方案

审计对象：`src/` 全量（2026-12 的架构维度审计，不涉及正确性判断）。
正确性维度另有 [`session-audit.md`](session-audit.md)，两份结论互补，不冲突。

状态：**六个阶段全部实施完毕**，验收通过；随后又做了两轮「清空体积豁免名单」，
体积护栏现在对全仓生效，没有例外名单。

## 进度

| 阶段                              | 状态 | 结果                                                                                            |
| --------------------------------- | ---- | ----------------------------------------------------------------------------------------------- |
| 一：消除重复的真相来源            | ✅   | 权限收成一张表、工具名单单一来源、命令前缀归一、示例清单改为生成                                |
| 二：把公共发送 SDK 从工具层搬出去 | ✅   | 新增 `src/messaging/send.ts`，`src/tools/qq.ts` 不再被工具层以外依赖                            |
| 三：拆 `src/session/manager.ts`   | ✅   | 3067 → 2271 行；新增 `storage-schema.ts` / `handover.ts` / 扩充 `find.ts`                       |
| 四：拆 `src/tools/qq.ts`          | ✅   | 1446 → `src/tools/qq/` 目录（7 个文件），工具名与注册选项收口                                   |
| 五：拆 `src/index.ts`             | ✅   | 1254 → 413 行；新增 `runtime/{bootstrap,service-lock,chat-claim,build,message-router,carry}.ts` |
| 六：边界收紧                      | ✅   | `PanelRuntime` 一次性注入、`src/overrides/` 拆成 core/decision、eslint 补体积护栏               |
| 七：清空体积豁免名单              | ✅   | 11 个历史大文件与 8 处巨型函数逐个拆开，豁免名单已清空                                          |

## 结果

| 指标                     | 重构前              | 重构后                                             |
| ------------------------ | ------------------- | -------------------------------------------------- |
| `src/index.ts`           | 1254 行             | 276 行                                             |
| `src/session/manager.ts` | 3067 行             | 拆成 `session/manager/` 目录（13 个文件）          |
| `src/tools/qq.ts`        | 1577 行             | 拆成 7 个文件（合计约 1470 行）                    |
| `src/overrides.ts`       | 535 行              | 拆成 `overrides/core.ts` + `overrides/decision.ts` |
| 单文件上限               | 无护栏              | 500 行（全仓生效，无例外）                         |
| 单函数上限               | 无护栏              | 150 行（全仓生效，无例外）                         |
| 循环依赖                 | 0                   | 0                                                  |
| 测试                     | 66 文件 / 1299 用例 | 66 文件 / 1314 用例                                |

`eslint.config.js` 里的体积护栏现在没有例外名单：拆一个降一个的历史豁免已经全部清空，
新写的代码与拆完的代码受同一条线管。

## 第二轮：清空体积豁免名单

第一轮只把新代码挡住，历史大文件原样留着。这一轮逐个拆开，拆完一个就把豁免条目删掉：

| 文件                            | 原状                                | 拆法                                                                                   |
| ------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| `src/config/fields.ts`          | 819 行                              | 拆成 `config/fields/` 目录（core/basics/messaging/runtime/output）                     |
| `src/config/registry.ts`        | 740 行 + `leafSchema` 188 行        | 拆成 `config/registry/` 目录（10 个文件），`leafSchema` 按类型拆成 10 个小函数         |
| `src/naplink/render.ts`         | 795 行                              | 拆成 `naplink/render/` 目录（7 个文件），共享片段单独成模块以断开 forward↔message 的环 |
| `src/panel/documents.ts`        | 656 行 + `saveToolProfiles` 152 行  | 拆成 `panel/documents/` 目录；面板路由另拆 `panel/routes/`                             |
| `src/panel/api.ts`              | `createPanelApp` 302 行             | 路由与中间件各自成文件，入口只剩装配                                                   |
| `src/index.ts`                  | `initialize` 254 行                 | 清理链、面板启动、服务锁重试各自成文件                                                 |
| `src/runtime/build.ts`          | `buildRuntime` 313 行               | 核心服务、会话、表情日记、本地注册、主动说话各自成文件，剩下的是编排                   |
| `src/runtime/local.ts`          | `registerLocal` 185 行              | 上下文钩子搬进 `runtime/context-hook.ts`                                               |
| `src/runtime/message-router.ts` | `createMessageRouter` 199 行        | 入站消息处理搬进 `runtime/inbound.ts`                                                  |
| `src/tools/qq/send.ts`          | 575 行 + `registerSendTools` 517 行 | 拆成 `tools/qq/send/` 目录（9 个文件），共用的发送动作收在 `helpers.ts`                |
| `src/session/manager.ts`        | 2268 行 + 100 个方法                | 拆成 `session/manager/` 目录（13 个文件）：门面只转发，逻辑按职责分模块                |

拆分过程中发现并修掉三处回归：媒体清理定时器在搬移时丢失、`注销工具` 卸载步骤被登记两次、
`停止接管重试定时器` 卸载步骤漏登记。三处都以「原文件的卸载步骤清单」逐条比对为准。

`src/session/manager.ts` 这一项单独说明：原来的类有 24 个实例字段、100 个方法，
拆开后是一个只做转发的门面类（`SessionManager`）加一个内部状态持有者（`ManagerImpl`），
真正的逻辑落在十个按职责划分的模块里——状态访问器、共享存储写入、启动读回、
消息去重、轮次、投递、缓冲、交接、生命周期。
各模块之间只通过 `ManagerHost` 这个接口打交道，彼此不持有引用，所以模块依赖是单向的。
搬移前后逐个方法比对过：99 个方法的函数体与签名在归一化后完全一致，
`SessionManager` 的 37 个 public 方法签名不变。

## 结论

骨架是好的：依赖图没有环，分层方向基本正确，测试资产充足（66 个文件 / 1299 个用例）。
问题集中在三个巨型单元与若干处重复的真相来源：

| 单元                     | 行数 | 问题                                                      |
| ------------------------ | ---- | --------------------------------------------------------- |
| `src/session/manager.ts` | 3067 | 106 个方法 / 24 个实例字段，混了 14 个职责簇              |
| `src/tools/qq.ts`        | 1577 | 21 个工具挤在一个 1168 行闭包里，同时兼任公共发送 SDK     |
| `src/index.ts`           | 1254 | 1056 行 `initialize`，内含 602 行 `setup` 闭包，最深 8 层 |

外加一个**真实隐患**：`qq_user_profile_write` 在工具层没有 owner 检查，
`tool-profiles.example.json` 的 deny 清单与代码里的 `ADMIN_DENY` 已经漂移。

## 不动的部分

以下模块已经拆得干净，重构不碰它们：

- `src/commands.ts` + `src/tui-commands.ts` —— 命令表单一来源，`/help` 由表生成，QQ 与 TUI 共用实现
- `src/config/*` —— 注册表驱动 + 一致性测试
- `src/runtime/share.ts` / `start.ts` / `src/restartable.ts` —— 状态机清晰，异常路径已处理
- `src/cleanup.ts` / `src/state-lock.ts` / `src/file-lock.ts`
- `web/src` —— 按路由分文件，UI 已抽到 `lib/components/ui`
- `src/panel/*` —— 只 import type，不复制命令表

## 实施原则

1. **先合并真相来源，再搬代码。** 每阶段结束时行为不变，只有等价变形。
2. **公共签名不变。** `SessionManager` 的 37 个 public 方法签名保持原样，
   8 个调用方与 4300+ 行测试不需要跟着改。
3. **每阶段跑一遍 `eslint .` + `tsc --noEmit` + `vitest run`。**
4. **注释只写必要的那一句。** 搬移时保留原有注释，不新增解释性注释。
5. **测试补在 `tests/`。** 新增的每个拆分点都要有对应的回归用例。

## 阶段一：消除重复的真相来源（极低风险）

### 1.1 会话覆盖字段清单

`src/panel/documents.ts` 的 `CHAT_OVERRIDE_FIELDS` 与 `src/overrides.ts` 的
`parseChatOverrides` 逐字段 if 链校验同一批字段，`saveChatOverrides` 又第三次重复校验
`wake.prefixes` 与 `profile`。

改法：清单从 `src/overrides.ts` 导出，`documents.ts` 直接复用。

### 1.2 工具权限收成一张表

`src/tools/policy.ts` 现在有三份清单：`ADMIN_DENY`、`OWNER_ONLY`、`ADMIN_ONLY`，
同一个约束（`qq_collect_sticker`、`qq_download_file`）在两份清单里各写一遍，
`qq_diary_*` 同在 `ADMIN_DENY` 与 `OWNER_ONLY`。

改法：合并成一张带 `minRole` 的表：

```ts
const TOOL_MIN_ROLE: Record<string, Role> = {
  qq_diary_write: "owner",
  qq_diary_read: "owner",
  qq_diary_list: "owner",
  qq_user_profile_write: "owner",
  qq_collect_sticker: "admin",
  qq_download_file: "admin",
  qq_send_file: "admin",
}
```

`ToolPolicy.allow()` 按这张表二次收口，替代现在三段互相重叠的删除逻辑。

### 1.3 `qq_user_profile_write` 补 owner 检查

`qq_diary_*` 在策略层与工具层双实现（`diaryTarget` 里判 `currentRole !== "owner"`），
而 `qq_user_profile_write` 只有策略层，工具层没有任何角色检查，
description 写着「只对主人开放」却全靠 `policy-guard` 兜。

改法：抽一个共用的 `requireOwner(sessionID)`，日记与画像写入都用它。

### 1.4 deny 清单改为生成

`tool-profiles.example.json` 的 deny 只有 `["qq_diary_*", "qq_send_file"]`，
比代码里的 `ADMIN_DENY` 少了 `qq_collect_sticker` 与 `qq_download_file`；
而 `index.ts` 用 `seedFile` 把这份示例播种到用户工作目录，
`parseToolPolicy` 对已存在的档位以文件为准 —— 用户拿到的就是漂移后的清单。

当前被 `ADMIN_ONLY` 的二次删除兜住，实际提权面没有打开，但这是靠第二层机制偶然兜住的。

改法：示例文件由 `defaultToolPolicy()` 生成，并加一条测试断言两者一致。
（`defaultToolPolicy()` 的 deny 从新的 `TOOL_MIN_ROLE` 表推导，工具名不再写两遍。）

### 1.5 发送类工具名单不再用正则重定义

`src/tools/send-guard.ts` 的 `SEND_TOOL = /^(?:qq_)?(?:send[_-]|delete_message$)/`
用正则重新定义了发送类工具名单：新增一个不叫 `send_*` 的出站工具时守卫会静默漏掉。

改法：从工具清单导出出站工具名单，守卫按名单判断。

### 1.6 命令前缀解析归一

现在有 4 套前缀实现：`commands.ts` 的 `stripCommandPrefix` 与 `splitArgs`、
`emoji/command.ts` 的 `/^\/?(?:qq-)?emoji-label\b[:：]?/i`、
`diary/command.ts` 的 `/^\/?(?:qq-)?diary\b[:：]?/i`（后两处连 `qq-` 都不走统一入口）。

改法：抽出 `parseCommandInvocation(text, name)`，四处共用。

### 1.7 帮助文案单一来源

核心命令的 `/help` 由 `commands.ts` 的 `helpText()` 从命令表生成，
但 `emoji/command.ts` 同时有 `EMOJI_LABEL_USAGE`（参数错误时返回）与
`EMOJI_LABEL_USAGE_LINES`（`/help` 展示）两份几乎相同的文案，
`diary/command.ts` 同样有 `DIARY_USAGE` 与 `DIARY_USAGE_LINES`。

改法：命令定义导出用法行，参数错误时也用同一份。

### 1.8 删掉两处死代码

- `CommandContext.source` —— 注释承诺「日记这类只给 owner 的命令据此收口」，
  `src/` 内 0 处读取；owner 收口实际靠 `isCommandChat`（QQ 侧只认 owner/admin 私聊）
  与 TUI 侧天然本地。字段与注释一并删除。
- `src/outbound.ts` 的 `prepareOutbound()` —— `src/` 内 0 处调用，只有测试在用。

### 1.9 注释语言统一

`src/instance.ts` 的 3 处注释是英文，全仓其余是中文。改成中文。

### 1.10 日记默认天数只留一处

`diary/command.ts` 的 `DIARY_LIST_DAYS`、`tools/qq.ts` 的 `(input.days ?? 7)`、
以及两处「默认 7 篇」的文案，各自写了一遍。

改法：常量下沉到 `src/diary/scope.ts`，三处共用。

### 1.11 文档漂移

`docs/guide/commands.md` 的命令表有 `/diary` 行，`docs/guide/configuration.md` 的同一张表没有；
`tests/docs.test.ts` 完全不校验命令表，漂移因此长期存活。

改法：补齐 `configuration.md`；`tests/docs.test.ts` 增加一条断言，
命令表里的每一行都要在两份文档里出现。

## 阶段二：把公共发送 SDK 从工具层搬出去（低风险）

`src/tools/qq.ts` 现在同时是三样东西：工具注册表、公共发送 SDK、入参归一化。
第 2 项让 `src/diary/command.ts`、`src/diary/scheduler.ts`、`src/emoji/command.ts`、
`src/tui-commands.ts`、`src/runtime/local.ts`、`src/index.ts` 都 import 工具注册文件 ——
这是全仓唯一一处跨层反向依赖。

改法：新建 `src/messaging/send.ts`，搬 `sendPayload`、`messageIdOf`、`sendPlainMessage`、
`createPlainSender`、`sendFileMessage` 与 `PlainSenderOptions`；6 个调用方改指向新文件。

## 阶段三：拆 `src/session/manager.ts`（低风险）

`SessionManager` 的 14 个职责簇与 106 个方法混在一个类里，前 620 行（20%）其实是
模块级的存储 schema 纯函数。

改法，按纯度递增：

1. `src/session/storage-schema.ts` —— 搬前 620 行的纯函数与类型
   （`parseStoredTarget`、`parseStoredState`、`toStoredState`、`Turn`、`ChatState`、
   `InflightTurn`、`StoredBinding`、`HandoverState`、`FailureNotifier` 等）。
   顺带统一 `parseStoredTarget` 与 `chat.ts` 的 `parseTargetKey` 的校验口径
   （前者接受 id=0/负数/小数，后者要求正整数），补上 `toStoredInflight`。
2. `src/session/handover.ts` —— 搬交接逻辑，并把 `instance.ts` 的内存交接通道
   与 manager 的存储交接通道统一到一个模块，切断 `instance.ts` 对 3000 行管理器的反向依赖。
3. 顺带清理：交接 TTL 判定（现在 5 遍）、跨进程写锁重试参数（现在内联 2 遍，
   与类里的 `PERSIST_RETRY_*` 构成两套并行机制）、「存储键 → 白名单」guard（现在 7 遍）。
4. `findSessionCandidates` 里那段死掉的 `collect` 通用化（`maxPages` 从未传入）一并删掉。

**约束：`SessionManager` 的 37 个 public 方法签名保持不变**，8 个调用方与现有测试不改。

## 阶段四：拆 `src/tools/qq.ts`（中风险）

21 个工具各自重复 `options: { namespace: TOOL_NAMESPACE, codemode: false }`（21 份字面量）、
`prepareSend` + `checkReplyPermission`（8 遍）、`prepareQuery`（9 遍）、
媒体来源校验（4 遍）、成功文案（4 个近乎相同的函数 + 1 处内联）。

改法：

1. 抽工具骨架 `defineTool({ name, kind, input, execute })`：
   `kind` 决定用 `prepareSend` 还是 `prepareQuery`，命名空间选项由骨架统一注入。
2. 按工具族拆文件：`src/tools/qq/shared.ts`（入参归一化与文案）、
   `context.ts`（权限与限流上下文）、`send.ts`、`emoji.ts`、`query.ts`、`diary.ts`、`user.ts`，
   `src/tools/qq/index.ts` 负责组装与注册后清单自校验。
3. `send_forward` 与 `send_poke` 改走已有的 `sendOutgoing` 骨架。

## 阶段五：拆 `src/index.ts`（中高风险）

`initialize` 1056 行里 61% 是接线、39% 是逻辑，
`setup` 闭包把装配代码与判定代码放在同一作用域（`renderContext`、SessionManager 的 4 个回调、
命令表拼装、`QQBotRuntime` 装配全是局部变量，无法单测也无法复用）。

改法：

- `src/runtime/bootstrap.ts` —— 配置加载、日志器切换、面板运行时、清理链注册
- `src/runtime/service-lock.ts` —— 面板服务锁的抢占、让出与心跳失效复核
- `src/runtime/message-router.ts` —— `handleMessage` / `scheduleMessage` / `scheduleNotice`
  与命令表拼装

入口目标：1254 行 → 400 行以内。

## 阶段六：边界收紧（低风险）

1. `PanelRuntime` 现在是可变服务定位器（一堆可选字段 + 入口逐个赋值），
   改成一次性注入。
2. `src/overrides.ts`（535 行）承担类型/默认值、解析器、`ChatOverrides` 类、
   唤醒判定纯策略四件事，把判定部分拆到独立模块便于单测。
3. `eslint.config.js` 补 `max-lines` / `max-lines-per-function` 护栏，
   防止体积重新长回来。

## 验收

每个阶段结束时：

```bash
bun run typecheck   # tsc --noEmit
bun run lint        # eslint .
bun run test        # vitest run
bun run format      # prettier --write .
```

基线：66 个测试文件 / 1299 个用例全绿，`eslint .` 零告警。

## 遗留风险

- 阶段三到阶段五是大规模搬移，行为等价靠现有 4300+ 行测试保证；
  阶段四的 `defineTool` 骨架会改写 21 个工具的注册代码，
  错误信息文案与失败标记协议（`failed` / `retryable`）必须逐字保持。
- 阶段五动的是启动顺序，跨进程交接与服务锁的时序敏感，
  以 `tests/runtime-handover.test.ts` 与 `tests/handover-storage.test.ts` 为准。
- 阶段四改了工具注册顺序（按族分批注册），功能等价；
  清单自校验与测试断言都是集合比较，顺序变化不影响。
- **体积护栏已经对全仓生效**：`legacySizeLimits` 名单清空，没有例外。
  下一步要盯的是别再长回去——`src/session/manager/` 里的模块各自都留了余量，
  新的职责应该进新文件，而不是塞进已有的模块。
- `src/session/manager/` 的门面类仍然有 37 个 public 方法要转发；
  内部状态集中在 `ManagerImpl` 一个类里（24 个字段）。
  如果还要再拆，得先给 `ManagerHost` 分层，而不是继续加字段。
- 这一轮的搬移都是等价变形，行为不变；但搬得越多，越要靠
  「原文件的卸载步骤清单」这类可比对的清单兜底，
  不能只看测试是否全绿。
