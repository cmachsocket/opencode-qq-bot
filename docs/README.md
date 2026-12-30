# 文档索引

文档分三层：**使用与运维**（`guide/`）、**改代码前要看的契约与现状**（`reference/`）、
**只读的评审与审计留痕**（`reviews/`、`comparisons/`）。

根目录的 [README.md](../README.md) 只写安装、配置与开发；这份索引负责回答
「现在该看哪一份文档」。每份文档开头都写明了状态（已实现 / 审计完成 / 已评审），
当前契约以「已实现」为准，历史留痕只用来追溯当初为什么那么改。

## 使用与运维（`guide/`）

| 文档                                   | 什么时候读                                            |
| -------------------------------------- | ----------------------------------------------------- |
| [配置参考](guide/configuration.md)     | 某个配置项叫什么、默认是什么、什么时候生效、取值限制  |
| [管理命令](guide/commands.md)          | `/status`、`/reset`、`/stop`、`/compact` 等命令的用法 |
| [配置中心与状态面板](guide/panel.md)   | 要用面板改配置、看运行状态、给单个会话做覆盖          |
| [日记（按天纪要）](guide/diary.md)     | 日记的行为约定、存储格式与权限矩阵                    |
| [收藏表情（表情包）](guide/emoji.md)   | 收藏表情的用法与模型怎么按标签调用                    |
| [用户档案与用户画像](guide/user-md.md) | `USER.md` 放在哪、模型怎么读、画像怎么维护            |
| [CI 审查工作流](guide/ci.md)           | 日常门禁跑什么、隐私与依赖扫描的边界（维护者向）      |
| [发布流程](guide/release.md)           | 发版、回滚、发布门禁（维护者向）                      |

## 契约与现状（`reference/`）

改代码前先看这两份：一份是不变量，一份是没修完的问题。

| 文档                                       | 什么时候读                                                       |
| ------------------------------------------ | ---------------------------------------------------------------- |
| [安全基线](reference/security-baseline.md) | 信任边界在哪、数据流向哪、哪些不变量不能改坏、每条由哪个测试盯着 |
| [已知问题](reference/known-issues.md)      | 已复现但还没修掉的问题；已修的条目也留痕，说明当时怎么修的       |

## 评审与审计留痕（`reviews/`）

历史记录，**只读**。结论已经落进代码、测试与 `CHANGELOG.md`；这里保留的是发现过程与修复做法，
用来追溯「当初为什么这么改」。

| 文档                                                           | 审计范围与结论                                                       |
| -------------------------------------------------------------- | -------------------------------------------------------------------- |
| [设计审查](reviews/design-review.md)                           | 早期 `src/` 全量设计审查：核心 P0/P1 已修                            |
| [运行时交接方案 (b′)](reviews/runtime-handover-plan.md)        | 把 NapCat 连接交给下一任持有者的方案、改动清单与验收标准（已实现）   |
| [安全审计报告](reviews/security-audit.md)                      | 2026-11-09 的全量安全审计与后续修复记录                              |
| [会话管理专项审计](reviews/session-audit.md)                   | 会话绑定 / 共享状态 / 上游轮次判定 / 消息队列，10 条疑点逐条结论     |
| [架构重构方案](reviews/refactor-plan.md)                       | 2026-12 的架构审计：三个巨型单元、重复的真相来源与分阶段落地方案     |
| [多实例锁与面板争用分析](reviews/multi-location-lock-panel.md) | 多 location 实例的机器锁与状态面板争用：两条线上报错的根因与修复方案 |
| [聊天归属方案](reviews/per-chat-ownership-plan.md)             | 把整机一把锁改成每个聊天一把锁：归属规则、消息分发与发送闸门         |
| [提交审计 cb7bb0b](reviews/commit-audit-cb7bb0b.md)            | 10 个提交：3 中危、5 低危，未改动代码                                |
| [提交审计 7a3a106](reviews/commit-audit-7a3a106.md)            | 7 个提交：2 高危、5 中危                                             |
| [提交审计 c90b2bc](reviews/commit-audit-c90b2bc.md)            | 8 个提交：3 高危、3 中危                                             |
| [提交审计 9699c96](reviews/commit-audit-9699c96.md)            | 10 个提交：0 高危、2 中危、9 低危                                    |
| [提交审计 e2cfecb](reviews/commit-audit-e2cfecb.md)            | 27 个提交：2 高危、3 中危                                            |
| [提交审计 d76447b](reviews/commit-audit-d76447b.md)            | 32 个提交：3 高危、9 中危（维护者裁定后已处理完可落地条目）          |
| [提交审计 4d05341](reviews/commit-audit-4d05341.md)            | 6 个提交：3 高危、5 中危、7 低危                                     |
| [提交审计 554c1c5](reviews/commit-audit-554c1c5.md)            | 22 个提交：4 高危、9 中危、12 低危                                   |
| [提交审计 0af32e6](reviews/commit-audit-0af32e6.md)            | 18 个提交：2 中危、3 低危，另 4 条提示                               |
| [提交审计 5744ec3](reviews/commit-audit-5744ec3.md)            | 7 个提交：1 高危、2 中危、1 低危，另 1 条提示（已全部修复）          |
| [提交审计 e2f2dd6](reviews/commit-audit-e2f2dd6.md)            | 18 个提交：2 高危、7 中危、7 低危，未改动代码                        |
| [提交审计 f631781](reviews/commit-audit-f631781.md)            | 14 个提交：0 高危、3 中危、8 低危，11 条已处置                       |
| [提交审计 ebaebb3](reviews/commit-audit-ebaebb3.md)            | 7 个提交：2 高危、4 中危、6 低危，12 条已处置                        |
| [提交审计 11c6a02](reviews/commit-audit-11c6a02.md)            | 17 个提交：1 高危、4 中危、8 低危，未改动代码                        |
| [提交审计 2928969](reviews/commit-audit-2928969.md)            | 14 个提交：0 高危、1 中危、10 低危，未改动代码                       |
| [提交审计 131f041](reviews/commit-audit-131f041.md)            | 13 个提交：0 高危、3 中危、11 低危，未改动代码                       |

## 竞品对比（`comparisons/`）

| 文档                                                           | 内容                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------ |
| [能力对比条目状态总览](comparisons/comparison-status.md)       | 每个候选条目现在是什么状态、落在哪个文件、配置面是什么 |
| [与 qq-bridge 的能力对比](comparisons/comparison-qq-bridge.md) | 评审记录：为什么提这条、参照项目怎么做的               |
| [与 AstrBot 的能力对比](comparisons/comparison-astrbot.md)     | 同上（只列 qq-bridge 文档里没有的增量）                |

## 归档约定

- 新文档放进对应目录，不要再往 `docs/` 根目录堆文件。
- 每份文档开头写清状态与用途；状态变了就改那一句，不要另开新文件。
- 审计与评审类文档留在 `reviews/`、`comparisons/`，只增不改（除非结论本身要修正）。
- 版本变化记在根目录的 [CHANGELOG.md](../CHANGELOG.md)，发布流程见 [guide/release.md](guide/release.md)。
