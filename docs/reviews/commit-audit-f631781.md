# 提交审计：f631781..HEAD

> 状态：审计完成，随后按报告把 11 条问题都处置了。范围内 14 个提交，发现 0 个高危、3 个中危、
> 8 个低危。每条都给了可复现的代码路径与位置；npm 现状用 `npm view` 核对过，
> `bun audit` 的结果是在本机实测的。处置见下面的「修复状态」。

审计范围：`f63178173296f4ab9780c086ed1be965f5a61e4d` 之后的全部提交，直到 `e24216e`。

| 提交      | 内容                                                               | 规模             |
| --------- | ------------------------------------------------------------------ | ---------------- |
| `57c37bf` | 修掉上一轮审计的遗留条目（日记摘要、会话查找、工具策略、档名校验） | 21 文件 +415/-50 |
| `105a3ac` | 把 `cross-spawn` 钉到 7.1.2                                        | 2 文件 +7/-1     |
| `6904d9f` | 精简 README，命令表挪进 `docs/guide/commands.md`                   | 4 文件 +50/-371  |
| `df699f4` | 发布 2.0.0                                                         | 3 文件 +8/-3     |
| `61b578e` | 启动时先建好基础目录与聊天工作目录                                 | 3 文件 +25/-8    |
| `e0ed3e5` | 发布 2.0.1                                                         | 2 文件 +10/-1    |
| `7fe5947` | 会话覆盖页只列已放行的聊天，删掉覆盖示例文件                       | 10 文件 +230/-44 |
| `b96d2e6` | 缺 `config/config.json` 时生成一份默认配置                         | 4 文件 +83/-4    |
| `7bf4e78` | 文档：准入对齐的覆盖与自动生成的配置                               | 5 文件 +71/-22   |
| `e23c13e` | 发布 2.0.2                                                         | 3 文件 +5/-5     |
| `54e1016` | 工具档位页从下拉框里挑工具名                                       | 12 文件 +202/-11 |
| `04b10fc` | 工具档位的输入框改成组合框                                         | 3 文件 +116/-68  |
| `5b58bc1` | 面板按聊天上传 / 下载 `USER.md`                                    | 10 文件 +936/-8  |
| `e24216e` | 文档：面板的 `USER.md` 上传与下载                                  | 4 文件 +107/-41  |

变更规模：51 个文件，+2191/-563。五块主线：

- **面板上传 / 下载 `USER.md`**：`src/panel/user-md.ts`（205 行，新增）、`src/panel/api.ts`（±58）、
  `src/user/store.ts`（±12）、`web/src/routes/ChatOverridesPage.svelte`（±173）、
  `tests/panel-user-md.test.ts`（225 行，新增）。
- **工具档位的组合框与工具名下拉**：`web/src/lib/components/TagInput.svelte`（±158）、
  `src/panel/tools.ts`（32 行，新增）、`src/panel/api.ts`（±15）、
  `web/src/routes/ToolProfilesPage.svelte`（±25）。
- **准入对齐的会话覆盖与配置自动生成**：`src/panel/documents.ts`（±47）、
  `src/config/initial.ts`（21 行，新增）、`src/config/live.ts`（±31）、`src/config/store.ts`（±3）。
- **目录与工作区**：`src/home.ts`（±29）、`src/session/manager.ts`（+9）。
- **文档与发布**：README 精简（`6904d9f`）、`docs/guide/commands.md`（新增）、
  `docs/reference/security-baseline.md`（±89）、`CHANGELOG.md`、三次版本发布。

验证基线（审计时 HEAD `e24216e`，工作区干净）：

- `bun run typecheck`（`tsc --noEmit` + `tsc -p tests/web/tsconfig.json`）通过，无输出。
- `bun run lint`（`eslint .`）通过，无告警。
- `bunx vitest run` 58 个文件 / 1182 个用例全绿（约 6.6s；vitest 提示没找到 Svelte 配置，
  用默认配置跑，不影响结果）。
- `bun audit --production --audit-level=high` **失败**：2 个高危（见中危 2）。CI 的门禁就是这条命令。

上游核对：

- `@opencode/plugin@2.2.5` 的 `ToolDomain.list`（`dist/promise/tool.d.ts:53-61`）返回
  `Promise<readonly (Info & { readonly id: string })[]>`，与 `src/panel/tools.ts` 的用法一致。
- `bun audit` 的通告库：`node-tar`（GHSA-25mm-r35j-6hgm）、`ws`（GHSA-37g9-w4hg-h9qr），
  两者都来自 `@opencode/plugin` 的传递依赖。
- npm 现状：`npm view @cmach_socket/opencode-qq-bot dist-tags` 的 `latest` 是 `2.0.1`，
  `2.0.2` 尚未发布，与 `docs/guide/release.md` 的描述一致。
- 上一轮审计的高危 2（模型自带的文件工具够得着 `USER.md`）本轮未重测，结论沿用。

---

## 修复状态

11 条都按报告处置了，没有留下「暂不处理」的条目。改完后的验证基线：
`bun run typecheck` 通过、`bun run lint` 通过、`bunx vitest run` 59 个文件 / 1198 个用例全绿、
`bun run audit:prod` 退出码 0。

| 编号   | 问题                                               | 状态   | 处置                                                                                                                                    |
| ------ | -------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 中危 1 | 自动生成的配置把全部默认值写死进文件               | 已修   | 只生成最小模板；启动时删掉文件里与默认值相同的项，默认值以后能生效                                                                      |
| 中危 2 | `bun audit --production --audit-level=high` 又红了 | 已处置 | tar 7.x 单独升不动（tar 8 破坏 `pacote` 的调用方式），改成 `audit:prod` 忽略这 9 条 tar 通告，理由写进 `docs/reference/known-issues.md` |
| 中危 3 | `USER.md` 的下载与列表不做准入判定                 | 已修   | 下载接口按准入判定返回 403；列表只对放行的聊天回传正文                                                                                  |
| 低危 1 | `TagInput` 失焦时把半截输入提交成标签              | 已修   | 失焦只在完全等于某条建议或没有建议匹配时才收下；补上下键导航与 aria 属性                                                                |
| 低危 2 | 上传失败后文件输入框不清空                         | 已修   | 成功失败都清空输入框，同一个文件能重传                                                                                                  |
| 低危 3 | 客户端按 UTF-8 解码上传的文件                      | 已修   | 严格 UTF-8 解码，非法字节直接报错；上传前先比大小                                                                                       |
| 低危 4 | 列表接口把每个 `USER.md` 全文读进内存              | 已修   | 超过上限的档案只报元信息，不回传正文                                                                                                    |
| 低危 5 | 面板在运行时接线完成前就开始监听                   | 已修   | 档名校验改成直接读工具配置文件，不再依赖运行时；覆盖写入改为按准入判定拒绝                                                              |
| 低危 6 | `ensureChatDirectory` 在热路径上用同步 `mkdirSync` | 已修   | 建过的目录记进集合，热路径只剩一次查表；建会话失败时补一次重建并重试                                                                    |
| 低危 7 | 档名校验依赖 `runtime.policy` 是否已接线           | 已修   | 同上                                                                                                                                    |
| 低危 8 | 会话覆盖允许写未放行的聊天                         | 已修   | 写入按准入判定拒绝，删除仍然放行，方便清理没放行的旧条目                                                                                |

---

## 高危

未发现高危问题。上一轮的高危 1（群成员可写画像，形成跨会话持久注入）没有被重新打开：
画像写入仍然是 `qq_user_profile_write`，走 `OWNER_ONLY`（`src/tools/policy.ts:62`），
而 `USER.md` 在 QQ 会话里插件从不写。`USER.md` 的落盘位置 `<home>/chats/<kind>-<id>/USER.md`
本范围没有改动（`5b58bc1` 只是把路径抽成 `userMdPath()` 供面板复用）。

---

## 中危

### 中危 1：自动生成的配置把全部默认值写死进文件，之后改默认不再生效

**本范围引入**（`b96d2e6`，文档在 `7bf4e78`）。以前缺 `config/config.json` 会直接拒绝启动，
现在插件自己生成一份写盘。生成的内容是「全部默认项 + `napcat.url` 占位」：

```ts
// src/config/initial.ts:18-21
export function initialConfig(): Record<string, unknown> {
  const defaults = structuredClone(DEFAULT_CONFIG) as Record<string, unknown>
  return { ...defaults, napcat: { url: INITIAL_NAPCAT_URL } }
}
```

`DEFAULT_CONFIG` 来自 `nodeDefaults`，它只跳过默认值为 `undefined` 的叶子：

```ts
// src/config/registry.ts:385
if (child.field.default === undefined) continue
```

四个后果：

1. **生成的文件里没有 `ownerQQ`**。它的默认值是 `undefined`（`src/config/fields.ts:95`），
   被 `nodeDefaults` 跳过；而 `docs/guide/configuration.md` 和启动告警都让主人「改掉 `ownerQQ`
   与 `access.allow`」，主人拿到的那份模板里根本没有 `ownerQQ` 这一项。
2. **面板的「来源」列从此全是「文件」**。判据是「文件里有这个值就算 file」：

   ```ts
   // src/panel/api.ts:445-448
   const fromFile = fileValue !== undefined
   ...
   source: fromFile ? ("file" as const) : ("default" as const),
   ```

   生成之后每一项都写进了文件，主人再也分不清哪些是自己设的、哪些只是默认值。

3. **以后改默认值，已经装好的机器收不到**。文件把当时的默认值钉死了，没有迁移、也没有
   「恢复默认」入口。
4. **新装机器会直接开面板并写盘一个令牌**。生成的文件里 `panel.enabled` 是 `true`、
   `panel.token` 是空串，于是 `ensureSecrets`（`src/config/live.ts:110-112`）会生成一个随机令牌
   明文写回 `config/config.json`，面板随即在 `127.0.0.1:7391` 上对外服务。
   以前缺配置文件会直接拒绝启动，现在变成「主人还没填 `ownerQQ`、一个群都不放行，
   但面板已经在跑了」。

复现：删掉 `config/config.json` → 启动 → 生成的文件里 `panel.port` 是 7391、
`diary.enabled` 是 true、`access.allow.groups` 是 `[]`，没有 `ownerQQ`；
再把 `src/config/fields.ts` 里 `panel.port` 的默认值改成 7400 → 已生成的那台机器仍然是 7391。

建议：只生成主人必须填的几项（`ownerQQ`、`access.allow.*`、`napcat.url`、`napcat.token`），
其余留给默认值；或者在生成时记下哪些键是自动生成的，让面板能继续显示真实来源，
并让默认值升级能落到已经装好的机器上。

### 中危 2：`bun audit --production --audit-level=high` 现在又红了，CI 门禁会挂

**本范围引入**（`105a3ac`）。该提交加了 `overrides: { "cross-spawn": "7.1.2" }`，
提交说明里断言审计已经干净。现在跑同一条命令会报 2 个高危：

- `node-tar`（`>=7.5.22 <8.0.0`，GHSA-25mm-r35j-6hgm），路径 `@opencode/plugin > @opencode/util`；
- `ws`（`>=8.0.0 <8.23.0`，GHSA-37g9-w4hg-h9qr），路径
  `@opencode/plugin > @opencode/util > @effect/platform-node`。

`.github/workflows/ci.yml:67` 跑的就是这条命令：

```yaml
run: bun audit --production --audit-level=high
```

所以 HEAD 的 CI 门禁是红的。`overrides` 只覆盖了 `cross-spawn` 一条，另外两条是
`@opencode/plugin` 的传递依赖，本仓库没有直接声明它们。

复现：`bun audit --production --audit-level=high`（本机实测，2 个高危）。

建议：如果声明范围内有打过补丁的版本，照 `105a3ac` 的做法加 `overrides`；否则把这条已知风险
写进 `docs/reference/known-issues.md`，写明它来自上游传递依赖，而不是本仓库漏升级。

### 中危 3：`USER.md` 的下载与列表接口不做准入判定，和上传接口不对称

**本范围引入**（`5b58bc1`）。上传路径有准入判定：

```ts
// src/panel/user-md.ts:183
if (!isTargetAllowed(runtime.config.access, target, runtime.config.ownerQQ)) {
```

读路径没有。`readUserMdText` 只是把文件读出来：

```ts
// src/panel/user-md.ts:76-81
export async function readUserMdText(
  ...
  return await readFile(pathOf(runtime, target), "utf8").catch(() => undefined)
}
```

`GET /api/user-md/file` 直接用它返回原文（`src/panel/api.ts:264-285`），
`listUserMd`（`src/panel/user-md.ts:138-143`）也把非准入聊天的档案内容回传，
只是做了已知密钥打码（`maskKnownSecrets`）。也就是说：**同一个接口组里，写入被
「这个聊天还没放行」挡住，读取却一路放行**，非准入聊天的 `USER.md` 原文能被下载。

面板是主人单人通道，这不构成越权（主人本来就能在磁盘上读到这些文件），但准入这条边界
在同一个特性里只落实了一半，而 `docs/guide/user-md.md` 只写了写入侧的「只对已放行的聊天落盘」。

复现：放行 `group:100`，在 `chats/group-200/` 放一个 `USER.md` → 面板「用户档案」页能列出
`group:200`（标记为未放行），点「下载」拿到原文。

建议：下载与列表也走 `isTargetAllowed`（未放行的条目不返回内容，或直接 403）；
至少在 `docs/guide/user-md.md` 里把读路径不受限写清楚。

---

## 低危

### 低危 1：`TagInput` 失焦时把半截输入提交成标签

**本范围引入**（`04b10fc`）。失焦时直接提交草稿：

```ts
// web/src/lib/components/TagInput.svelte:116-119
onblur={() => {
  open = false
  add()
}}
```

建议列表是按子串过滤的，用户顺手打半个前缀是很自然的动作，这一半截就会变成一个
「看起来完整」的标签，而它匹配不到任何工具。在工具档位的**拒绝列表**里，这意味着想拒掉的工具
其实没被拒掉，而且界面上看不出来。

无障碍方面：输入框有 `role="combobox"`、`aria-expanded`、`aria-autocomplete`
（`web/src/lib/components/TagInput.svelte:106-108`），但没有 `aria-controls` 与
`aria-activedescendant`；`role="listbox"` 的容器没有键盘导航，每个 `role="option"` 上的
`aria-selected` 是写死的 `false`（`:123-130`）。

建议：失焦时只在草稿为空或与某个建议项完全一致时才提交；补上 `aria-controls`、
`aria-activedescendant` 与上下键选择。

### 低危 2：上传失败后文件输入框不清空，同一个文件没法重试

**本范围引入**（`5b58bc1`）。`sendArchive` 自己吞掉错误（`web/src/routes/ChatOverridesPage.svelte:141`），
不往上抛；清空输入框只在成功分支里做：

```ts
// web/src/routes/ChatOverridesPage.svelte:161-162
await sendArchive(chat, await readFileText(file))
input.value = ""
```

服务端返回 400（比如「这个聊天还没放行」或「档案太大」）之后，输入框还留着上次的文件，
再选同一个文件不会触发 `change`，想重试得换一个文件或者刷新页面。

建议：无论成功失败都清空输入框（错误信息已经由 `fail()` 给出）。

### 低危 3：客户端按 UTF-8 解码上传的文件，非 UTF-8 的档案会被静默改写

**本范围引入**（`5b58bc1`）。`readFileText` 用的是不指定编码的 `readAsText`：

```ts
// web/src/routes/ChatOverridesPage.svelte:131-138
const reader = new FileReader()
reader.readAsText(file)
```

非法字节会变成 U+FFFD，于是 GBK / UTF-16 的 `USER.md` 上传后内容被静默改写，
主人不会收到任何提示。客户端也没有大小检查：大文件会先整个读进内存，再被服务端按
64 KiB 拒掉。

建议：读成 `ArrayBuffer` 后按 UTF-8 严格解码，失败就报错；上传前先按字节数拦一道。

### 低危 4：列表接口把每个聊天的 `USER.md` 全文读进内存，读取路径没有大小上限

**本范围引入**（`5b58bc1`）。64 KiB 的上限只在写入时校验
（`src/panel/user-md.ts:177-182`），读取时没有：

```ts
// src/panel/user-md.ts:140-143
const text = await readFile(path, "utf8").catch(() => undefined)
```

`USER.md` 是用户手写、插件不限制的档案，主人也可以绕过面板直接往目录里放文件，
大小不受控。面板每次打开这一页都会把所有聊天的档案全文读进内存再回传。

建议：读取时也按 `MAX_USER_MD_BYTES` 截断或标记超限，列表只回传摘要。

### 低危 5：面板在运行时接线完成前就开始监听

**本范围放大**（监听顺序是 `554c1c5` 引入的，在本范围之外；`57c37bf` 让它第一次变成可见故障）。
面板在 `src/index.ts:338` 就开始监听，而运行时是之后才一项一项接上的：

```
src/index.ts:338   await panel.start()
src/index.ts:423   panelRuntime.client = client
src/index.ts:457   panelRuntime.limiter = limiter
src/index.ts:477   panelRuntime.policy = policy
src/index.ts:486   panelRuntime.overrides = overrides
src/index.ts:517   panelRuntime.manager = manager
src/index.ts:598   panelRuntime.diary = diaryScheduler
```

在这个窗口里进来的请求会拿到半成品运行时。`57c37bf` 之前这只会导致静默的空行为，
现在变成一条用户可见的报错：`saveChatOverrides` 读到的 `runtime.policy` 是 `undefined`，
`profileNames` 为空，于是每个带 `profile` 的写入都被
「读不到工具配置，无法确认配置档 X 是否存在」挡下（`src/panel/documents.ts:349-350,435-441`）。

建议：把 `panel.start()` 挪到运行时接线完成之后，或者给面板加一个「就绪」开关。

### 低危 6：`ensureChatDirectory` 在异步热路径上用同步 `mkdirSync`

**本范围引入**（`61b578e`）。聊天目录改成提前创建，用的是同步调用：

```ts
// src/session/manager.ts:494-495
private ensureChatDirectory(target: ChatTarget): void {
  mkdirSync(this.locationFor(target).directory as string, { recursive: true, mode: 0o700 })
}
```

它被 `resolveSession`（`:2151`）调用，也就是每条消息都会走一次，在事件循环里同步做文件系统操作。
这也是 `src/` 里除 `src/logger.ts` 外唯一一处同步 fs 调用，与仓库其它地方的异步 fs 不一致。
另外 `as string` 这个断言是多余的：`Location.PublicRef.directory` 一定存在。

建议：改成 `await mkdir(..., { recursive: true, mode: 0o700 })`，并去掉断言。

### 低危 7：工具档位的档名校验依赖 `runtime.policy` 是否已接线

**本范围引入**（`57c37bf`）。写会话覆盖时，档名必须真的存在：

```ts
// src/panel/documents.ts:349-350
const policyFile = await runtime.policy?.current()
const profileNames = policyFile ? Object.keys(policyFile.profiles) : []
```

```ts
// src/panel/documents.ts:435-441
if (normalized.profile && !profileNames.includes(normalized.profile)) {
  problems.push({
    path: `${field}.profile`,
    message:
      profileNames.length > 0
        ? `配置档 ${normalized.profile} 不存在`
        : `读不到工具配置，无法确认配置档 ${normalized.profile} 是否存在`,
  })
}
```

失败闭合是对的（读不到配置就不放行任意档名），但这条分支的触发条件是
`runtime.policy` 还没接上，而不是配置真的读坏了，报错文案把两种情况混在一起
（见低危 5）。另外 `profileNames` 只包含 `parseToolPolicy` 合并后的档位，
自定义档位名存在 `tool-profiles.json` 里时能通过校验，这一层是对的。

建议：把「运行时还没就绪」和「配置读不出来」分成两种提示。

### 低危 8：会话覆盖仍然允许写未放行的聊天，和 `USER.md` 的写入策略不一致

**本范围引入**（`7fe5947` + `5b58bc1`）。`7fe5947` 让会话覆盖页只列已放行的聊天，
`5b58bc1` 又在同一个面板里加上了有准入判定的 `USER.md` 上传；但 `saveChatOverrides`
的写入侧一直没加准入判定 —— `src/panel/documents.ts` 里从来没有引入过 `isTargetAllowed`
（`7fe5947` 只引入了用于列表的 `allowedTargets`，`:3`）。于是主人可以给还没放行的聊天预先写好
工具档位与开关，等这个聊天被放行时立刻生效。

写入的是主人的意图，风险不高，但同一个面板里 `USER.md` 的写入拦了、覆盖的写入没拦
（中危 3），策略不一致。界面上两处都标了「未放行」
（`web/src/routes/ChatOverridesPage.svelte:85-87` 与 `:508-510`），区别只在
`USER.md` 那一列把上传按钮禁用了。

建议：要么两边都放行、要么两边都拦。

---

## 未核实与遗留风险

- 上游 OpenCode 对工作目录外读写的默认放行行为（上一轮的高危 2）本轮没有重测，结论沿用。
  `5b58bc1` 把 `USER.md` 从「用户自己写的文件」变成「面板可上传」的常驻档案，而它仍然会由
  `src/user/inject.ts:48` 以「用户自己写的，以用户为准」的身份注入模型上下文 ——
  上一轮这条遗留风险被本范围放大了，但根因在上游权限默认值，插件侧没有解法。
- `bun audit` 的结果取决于当下的通告库，后续通告还会变；CI 门禁是同一条命令。
- npm 现状用 `npm view` 核对过（`latest` = `2.0.1`）；`2.0.2` 仍未发布，
  CI 暂存与 2FA 批准流程没有核实。
- `ctx.tool.list()` 的返回形状已对照 `@opencode/plugin@2.2.5` 的
  `dist/promise/tool.d.ts:53-61` 核实一致；插件自己的 `qq_*` 工具通过
  `ctx.tool.transform(...)` 注册（`src/tools/qq.ts:718`），确实出现在下拉列表里。
- `tests/panel-user-md.test.ts` 覆盖了 401、跨站 403、准入判定、密钥打码、64 KiB 上限、
  原子写入与备份，但没有一条断言下载接口的准入行为（中危 3 就是从这个缺口看出来的）。
