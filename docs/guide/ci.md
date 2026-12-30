# CI 审查工作流

> 状态：**已实现**。`.github/workflows/ci.yml` 在日常提交上跑完整门禁，规则与发布门禁同源。

CI 负责回答两个问题：这次改动有没有带进隐私信息，以及代码、面板前端和运行时依赖是否还健康。
发布工作流（[release.md](release.md)）复用同一套检查规则，但扫描范围和权限更严，两步的关系见文末。

## 触发与并发

| 触发                | 说明                                            |
| ------------------- | ----------------------------------------------- |
| `push` 到 `main`    | 扫本次 push 引入的提交（`github.event.before`） |
| `pull_request`      | 扫 PR 的 `base.sha` → `head.sha`                |
| `workflow_dispatch` | 手动跑一轮，扫描范围为 `sha~1` → `sha`          |

- 权限只有 `contents: read`，CI 不需要写仓库或发布权限。
- 并发组是 `ci-<workflow>-<ref>` 且 `cancel-in-progress: true`：同一分支的新 push 会取消旧的一轮，
  省 runner 也不让过时结果堵住队列。
- 只跑 `ubuntu-latest`；Windows 路径差异等真出问题再补。

## 为什么只有一个 job

`check` 一个 job 依次跑完所有步骤，不再拆成多个并行 job：多个 job 同时下载 bun 二进制会被限流，
单 job 顺序执行更稳，失败时日志也在一条链路上。步骤顺序按「最便宜、最容易先失败的先跑」排列。

## 步骤与设计约束

| 步骤               | 命令 / action                          | 设计要点                                                                                                           |
| ------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 检出               | `actions/checkout@v5`                  | `fetch-depth: 0`：隐私扫描的 action 要解析 `base` / `head` 的 commit，浅克隆不够                                   |
| 隐私扫描           | `trufflesecurity/trufflehog@v3.99.8`   | 固定 action 版本，`version: 3.99.8` 也显式写死（action 默认用 `latest`）；只跑离线自定义检测器                     |
| 安装 Bun           | `oven-sh/setup-bun@v2`                 | 固定 `bun-version: "1.4.4"`，与本机开发版本对齐                                                                    |
| 安装依赖           | `bun install --frozen-lockfile`        | 锁文件必须与 `package.json` 一致，不允许隐式升级                                                                   |
| 类型检查           | `bun run typecheck`                    | 同时检查 `tests/` 与 `web/` 的 tsconfig                                                                            |
| Lint / 格式        | `bun run lint`、`bun run format:check` | `eslint .` 与 `prettier --check .`，不通过即失败                                                                   |
| 面板前端检查与构建 | `web:check`、`web:build`               | 前端产物随包分发：`web/node_modules` 冻结安装，类型检查与构建都要过                                                |
| 测试               | `bun run test`                         | `vitest run`；含 `tests/notice.test.ts`，检查 LICENSE ↔ `package.json` 与 NOTICE 覆盖全部运行时依赖                |
| 依赖漏洞扫描       | `bun run audit:prod`                   | 只查运行时依赖、高危及以上；`tar` 系列通告逐条忽略（原因与清单见 [known-issues.md](../reference/known-issues.md)） |

### 隐私扫描的 `base` / `head`

同一步要覆盖三种入口，表达式按事件取范围：

- PR：`github.event.pull_request.base.sha` → `github.event.pull_request.head.sha`
- 手动触发：`format('{0}~1', github.sha)` → `github.sha`（避免两个参数为空导致命令行解析出错）
- push：`github.event.before` → `github.sha`

`extra_args` 固定为 `--config=scripts/trufflehog.yml --include-detectors=CustomRegex --no-verification`：
只跑项目自己的隐私规则（真实 QQ 群号、凭证赋值、PEM 私钥），离线不联网验证。
**不要在 `extra_args` 里再加 `--fail`**：action 自带该参数，trufflehog 遇到重复参数会直接报错退出。
规则、排除词与检测器写法见 `scripts/trufflehog.yml`；本地可用 `bun run privacy:scan` 扫全部历史。

### 依赖漏洞扫描的边界

`audit:prod` 只查生产依赖（`web/` 开发依赖与测试工具不计入），阈值是 `high`。
当前 `tar` 7 的 21 条通告被逐条写在脚本的 `--ignore` 里，因为上游 `pacote` 仍依赖 `tar` 7 的流式接口，
强行覆盖到 tar 8 会打断 npm 安装链路；其余任何新通告仍会让 CI 变红。上游修好后把脚本改回原样。

## 本地复现

```sh
bun install --frozen-lockfile
bun install --cwd web --frozen-lockfile
bun run typecheck
bun run lint
bun run format:check
bun run web:check
bun run web:build
bun run test
bun run audit:prod
bun run privacy:scan   # 需要本地有 trufflehog；CI 一定跑
```

或至少跑 `bun run ci`（类型检查 + Lint + 测试 + 格式检查）。

## 与发布工作流的关系

`.github/workflows/release.yml` 的 `verify` 复用同样的步骤与版本固定，差异在三处：

- 触发入口是 `v*` tag，不发 PR / push 事件。
- 隐私扫描从根提交一路扫到标签（自定义检测器 + 内置检测器 `--only-verified`），
  兜住「标签指向的提交没被 CI 扫过」的情况；CI 只扫本次提交范围。
- 门禁通过后还会跑 `release-check --tag`，再由 `publish` 暂存到 npm 并建 GitHub Release。

日常 CI 应当是绿的再发布；完整发布流程见 [release.md](release.md)。

## 相关文件

- `.github/workflows/ci.yml`：本工作流。
- `.github/workflows/release.yml`：发布门禁与发布步骤。
- `scripts/trufflehog.yml`：隐私扫描自定义检测器与排除词。
- `package.json`：`ci`、`audit:prod`、`privacy:scan`、`web:*` 等本地脚本。
- [security-baseline.md](../reference/security-baseline.md)：提交前需要对照的不变量清单。
