/**
 * 配置项清单：唤醒、消息收集、回复、出站限流与敏感拦截。
 *
 * 清单本身由 `src/config/fields/core.ts` 的类型约束，
 * 汇总顺序由 `src/config/fields/index.ts` 决定。
 */

import type { ConfigField } from "./core"

export const MESSAGING_FIELDS: readonly ConfigField[] = [
  // 唤醒
  {
    path: "wake.prefixes",
    group: "wake",
    type: "stringList",
    label: "全局唤醒前缀",
    description: "消息以这些前缀开头就必须回复",
    default: ["/"],
    hot: true,
  },
  {
    path: "wake.ignorePrefixes",
    group: "wake",
    type: "stringList",
    label: "忽略前缀",
    description: "消息以这些前缀开头就完全不理：不回复，也不进模型上下文",
    default: [],
    hot: true,
  },
  {
    path: "wake.ignoreAtAll",
    group: "wake",
    type: "boolean",
    label: "忽略 @全体成员",
    description: "群里 @ 全体成员时不唤醒机器人",
    default: true,
    hot: true,
  },
  {
    path: "wake.replyToSelf",
    group: "wake",
    type: "boolean",
    label: "回复机器人自己也要回",
    description: "回复了机器人自己的消息时必须回复",
    default: true,
    hot: true,
  },
  {
    path: "wake.ignoreAtOthers",
    group: "wake",
    type: "boolean",
    label: "忽略 @他人",
    description: "群里第一个 @ 指向别人时不唤醒机器人",
    default: true,
    hot: true,
  },

  // 消息收集
  {
    path: "collect.privateMs",
    group: "collect",
    type: "number",
    label: "私聊收集窗口（毫秒）",
    description: "私聊收到消息后先攒一会儿再一起回复，0 表示立即回复",
    default: 10_000,
    min: 0,
    step: 100,
    hot: true,
  },
  {
    path: "collect.groupMs",
    group: "collect",
    type: "number",
    label: "群聊收集窗口（毫秒）",
    description: "群聊收到消息后先攒一会儿再一起回复，0 表示立即回复",
    default: 60_000,
    min: 0,
    step: 100,
    hot: true,
  },

  // 回复
  {
    path: "reply.minDelayMs",
    group: "reply",
    type: "number",
    label: "分段延迟下限（毫秒）",
    description: "分段之间随机等待的下限",
    default: 0,
    min: 0,
    hot: true,
  },
  {
    path: "reply.maxDelayMs",
    group: "reply",
    type: "number",
    label: "分段延迟上限（毫秒）",
    description: "分段之间随机等待的上限，0 表示用固定间隔",
    default: 0,
    min: 0,
    hot: true,
  },
  {
    path: "reply.segmentChars",
    group: "reply",
    type: "number",
    label: "单段字数上限",
    description: "单条消息超过该字数就拆成多段发送",
    default: 150,
    min: 1,
    step: 1,
    hot: true,
  },
  {
    path: "reply.forwardThresholdChars",
    group: "reply",
    type: "number",
    label: "合并转发阈值",
    description: "单条回复超过该字数就改用合并转发，0 表示关闭",
    default: 1500,
    min: 0,
    hot: true,
  },
  {
    path: "reply.requirePermission",
    group: "reply",
    type: "boolean",
    label: "回复前先说明理由",
    description: "群里发消息前模型要先说明为什么要回复",
    default: true,
    hot: true,
  },

  // 出站限流
  {
    path: "rateLimit.maxPerMinute",
    group: "rateLimit",
    type: "number",
    label: "每分钟最多发多少条",
    description: "0 表示不限制",
    default: 8,
    min: 0,
    hot: true,
  },
  {
    path: "rateLimit.maxPerHour",
    group: "rateLimit",
    type: "number",
    label: "每小时最多发多少条",
    description: "0 表示不限制",
    default: 60,
    min: 0,
    hot: true,
  },
  {
    path: "rateLimit.minGapMs",
    group: "rateLimit",
    type: "number",
    label: "发送最小间隔（毫秒）",
    description: "相邻两次发送之间的最小间隔，0 表示不限制",
    default: 1500,
    min: 0,
    hot: true,
  },
  {
    path: "rateLimit.stall",
    group: "rateLimit",
    type: "boolean",
    label: "触顶后等窗口结束",
    description: "打开后等窗口结束再发，而不是直接拒绝",
    default: false,
    hot: true,
  },
  {
    path: "rateLimit.stallMaxWaitMs",
    group: "rateLimit",
    type: "number",
    label: "最多等多久（毫秒）",
    description: "等待窗口结束的上限，超过就直接拒绝",
    default: 60000,
    min: 0,
    hot: true,
  },

  // 敏感拦截
  {
    path: "sensitive.enabled",
    group: "sensitive",
    type: "boolean",
    label: "拦截敏感出站消息",
    description: "命中凭证的出站消息整条拦下，不发送",
    default: true,
    hot: true,
  },

]
