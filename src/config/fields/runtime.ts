/**
 * 配置项清单：事件订阅、补发提醒、历史补齐、保活、追踪与日志。
 *
 * 清单本身由 `src/config/fields/core.ts` 的类型约束，
 * 汇总顺序由 `src/config/fields/index.ts` 决定。
 */

import type { ConfigField } from "./core"

export const RUNTIME_FIELDS: readonly ConfigField[] = [
  // 事件订阅
  {
    path: "events.subscribe",
    group: "events",
    type: "stringList",
    label: "订阅的事件类别",
    description: "message / notice，写错的类别会被忽略并告警",
    default: ["message"],
    hot: true,
  },
  {
    path: "events.notices",
    group: "events",
    type: "stringList",
    label: "关心的通知",
    description: "留空表示这类通知全收",
    default: [],
    hot: true,
  },
  {
    path: "events.inject",
    group: "events",
    type: "boolean",
    label: "通知注入会话上下文",
    description: "通知以附带信息出现在下一轮上下文里",
    default: true,
    hot: true,
  },

  // 补发提醒
  {
    path: "reminder.enabled",
    group: "reminder",
    type: "boolean",
    label: "提醒模型补发",
    description: "模型一轮没调用发送工具时提醒它补一次",
    default: true,
    hot: true,
  },
  {
    path: "reminder.max",
    group: "reminder",
    type: "number",
    label: "连续提醒次数上限",
    description: "避免模型陷入补发循环",
    default: 2,
    min: 0,
    step: 1,
    hot: true,
  },

  // 续跑
  {
    path: "resume.enabled",
    group: "resume",
    type: "boolean",
    label: "意外中断后自动续跑",
    description: "上游意外打断时让模型接着完成这一轮；用户 /stop 不续跑",
    default: true,
    hot: true,
  },
  {
    path: "resume.maxAttempts",
    group: "resume",
    type: "number",
    label: "单轮续跑次数上限",
    description: "连续中断到这个次数就停下并告知用户，0 表示不续跑",
    default: 3,
    min: 0,
    step: 1,
    hot: true,
  },

  // 历史补齐
  {
    path: "history.count",
    group: "history",
    type: "number",
    label: "补齐多少条历史",
    description: "新建会话时补齐的历史消息条数，0 表示关闭",
    default: 20,
    min: 0,
    hot: true,
  },

  // 保活
  {
    path: "keepAlive.enabled",
    group: "keepAlive",
    type: "boolean",
    label: "启用保活心跳",
    description: "周期性写回会话元数据，避免被 OpenCode 空闲卸载",
    default: true,
  },
  {
    path: "keepAlive.seconds",
    group: "keepAlive",
    type: "number",
    label: "保活间隔（秒）",
    description: "必须小于 OpenCode 的 location 空闲超时",
    default: 1200,
    min: 0,
    exclusiveMin: true,
  },

  // 调用链追踪
  {
    path: "trace.enabled",
    group: "trace",
    type: "boolean",
    label: "记录调用链追踪",
    description: "一条入站消息的完整处理链",
    default: true,
  },
  {
    path: "trace.dir",
    group: "trace",
    type: "path",
    label: "追踪文件目录",
    description: "留空表示与日志同目录",
    default: "",
  },
  {
    path: "trace.maxSizeMb",
    group: "trace",
    type: "number",
    label: "追踪容量上限（MB）",
    description: "追踪文件总容量上限",
    default: 80,
    min: 0,
    exclusiveMin: true,
  },
  {
    path: "trace.retentionDays",
    group: "trace",
    type: "number",
    label: "追踪保留天数",
    description: "超过保留天数的追踪文件会被删除",
    default: 7,
    min: 1,
    step: 1,
  },

  // 日志
  {
    path: "log.level",
    group: "log",
    type: "enum",
    label: "日志级别",
    description: "debug / info / warn / error",
    default: "info",
    options: ["debug", "info", "warn", "error"],
    hot: true,
  },
  {
    path: "log.dir",
    group: "log",
    type: "path",
    label: "日志目录",
    description: "留空表示用 XDG 状态目录",
    default: "",
  },
  {
    path: "log.maxSize",
    group: "log",
    type: "text",
    label: "单个日志文件大小上限",
    description: "winston 的文件大小写法，例如 5m",
    default: "5m",
  },
  {
    path: "log.maxFiles",
    group: "log",
    type: "number",
    label: "保留历史日志份数",
    description: "按天轮转后最多保留多少份",
    default: 5,
    min: 1,
    step: 1,
  },
]
