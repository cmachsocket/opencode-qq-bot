import { parseTargetKey, type ChatTarget } from "../chat"
import {
  type ChatOverride,
  type ChatOverridesFile,
  type CollectPolicy,
  DEFAULT_COLLECT_POLICY,
  type WakePolicy,
  DEFAULT_WAKE_POLICY,
} from "./core"

/** 触发必回的原因，给模型一句准确的话。 */
export type WakeReason = "private" | "all" | "mention" | "prefix" | "at_all" | "reply"

/** 一次唤醒判定需要的消息特征。 */
export interface WakeContext {
  /** 消息里 @ 了机器人。 */
  mentioned: boolean
  /** 消息里 @ 了全体成员。 */
  atAll: boolean
  /** 消息里第一个 @ 指向的是别人。 */
  atOthersFirst: boolean
  /** 这条消息回复的是机器人自己。 */
  replyToSelf: boolean
  /** 消息正文。 */
  text: string
}

/** 唤醒判定的结果。 */
export interface WakeDecision {
  /** 本轮是否必须回复。 */
  required: boolean
  /** 触发必回的原因。 */
  reason?: WakeReason
  /** 这条消息明确不是在跟机器人说话，别插话。 */
  suppress?: boolean
  /** 这条消息命中忽略前缀：整条都不该进模型上下文。 */
  ignored?: boolean
}

/** 这个聊天是不是完全不响应了：群里把 wake 设成 none 就是。 */
export function chatMuted(override: ChatOverride, target: ChatTarget): boolean {
  return target.kind === "group" && override.wake === "none"
}

/**
 * 这条消息是不是命中了忽略前缀。
 *
 * 命中就整条丢掉：不进模型上下文，也不回复。忽略前缀比任何唤醒规则都优先，
 * 连直接 @ 机器人也一样：运营方说这条不理，就不理。
 * 会话覆盖里写了忽略前缀就完全替换全局的，没写才用全局的。
 */
export function ignoredByPrefix(
  override: ChatOverride,
  text: string,
  policy: WakePolicy = DEFAULT_WAKE_POLICY,
): boolean {
  const prefixes = override["wake.ignorePrefixes"] ?? policy.ignorePrefixes
  const trimmed = text.trimStart()
  return prefixes.some((prefix) => prefix && trimmed.startsWith(prefix))
}

/**
 * 这次要不要让模型必须回复，以及为什么。
 *
 * 判定顺序：命中忽略前缀就整条不理；私聊必回；聊天自己写死的唤醒方式优先；
 * 被直接 @ 一定回；群里第一个 @ 指向别人时这条消息不是跟机器人说的；
 * 其余看全局前缀、@全体成员与回复机器人自己。
 */
export function wakeDecision(
  override: ChatOverride,
  target: ChatTarget,
  context: WakeContext,
  policy: WakePolicy = DEFAULT_WAKE_POLICY,
): WakeDecision {
  // 忽略前缀最先看：命中就整条丢掉，连 @ 了机器人也不回。
  if (ignoredByPrefix(override, context.text, policy)) return { required: false, ignored: true }
  // 私聊都是冲着机器人来的，永远必回。
  if (target.kind === "private") return { required: true, reason: "private" }
  // 静音的群完全不理。
  if (override.wake === "none") return { required: false }
  // 逐条回复的群每条都要回：写死的配置优先于其它规则。
  if (override.wake === "all") return { required: true, reason: "all" }
  // 被直接 @ 时一定回，不管这个聊天配了什么。
  if (context.mentioned) return { required: true, reason: "mention" }
  // 群里第一个 @ 的是别人：这条消息不是跟机器人说的，别插话。
  if (policy.ignoreAtOthers && context.atOthersFirst) return { required: false, suppress: true }
  // 前缀模式只看这个聊天自己的前缀。
  if (override.wake === "prefix") {
    const text = context.text.trimStart()
    const prefixes = override["wake.prefixes"] ?? []
    return prefixes.some((prefix) => prefix && text.startsWith(prefix))
      ? { required: true, reason: "prefix" }
      : { required: false }
  }
  // 全局前缀。
  for (const prefix of policy.prefixes) {
    if (prefix && context.text.trimStart().startsWith(prefix)) {
      return { required: true, reason: "prefix" }
    }
  }
  // @全体成员：默认忽略，群里点名全体成员多半不是在跟机器人说话。
  if (context.atAll && !policy.ignoreAtAll) return { required: true, reason: "at_all" }
  // 回复了机器人自己：顺着回。
  if (context.replyToSelf && policy.replyToSelf) return { required: true, reason: "reply" }
  return { required: false }
}

/**
 * 这个聊天允不允许主动说话。
 *
 * 默认拒绝：必须在这个聊天的会话覆盖里显式写 `proactive.enabled: true` 才会主动开口。
 */
export function proactiveAllowed(override: ChatOverride, target: ChatTarget): boolean {
  if (override["proactive.enabled"] !== true) return false
  return !chatMuted(override, target)
}

/** 主动说话范围：会话覆盖里打开主动说话、且聊天键合法的那些聊天。 */
export function proactiveScopeChats(file: ChatOverridesFile): ChatTarget[] {
  const chats: ChatTarget[] = []
  for (const [key, override] of Object.entries(file.chats)) {
    if (override["proactive.enabled"] !== true) continue
    const target = parseTargetKey(key)
    if (target) chats.push(target)
  }
  return chats
}

/**
 * 这个聊天实际生效的消息收集窗口（毫秒）。
 *
 * 聊天自己写的覆盖优先，没写就用全局的。私聊看 `collect.privateMs`，
 * 群聊看 `collect.groupMs`。0 表示不收集：收到消息就立刻回复。
 */
export function collectWindowMs(
  override: ChatOverride,
  target: ChatTarget,
  policy: CollectPolicy = DEFAULT_COLLECT_POLICY,
): number {
  const own = target.kind === "group" ? override["collect.groupMs"] : override["collect.privateMs"]
  const fallback = target.kind === "group" ? policy.groupMs : policy.privateMs
  const value = typeof own === "number" ? own : fallback
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

/** 收集窗口的简明写法：0 表示立即回复。 */
function describeCollectMs(ms: number): string {
  return ms > 0 ? `${ms}ms` : "立即"
}

/** 覆盖配置的简明描述，给 `/status` 看。 */
export function describeOverride(
  override: ChatOverride,
  target?: ChatTarget,
  policy: CollectPolicy = DEFAULT_COLLECT_POLICY,
): string {
  const parts: string[] = []
  parts.push(override.wake ? `唤醒 ${override.wake}` : "唤醒 mention（默认）")
  if (override.wake === "prefix") {
    const prefixes = override["wake.prefixes"]?.join(" / ")
    parts.push(`前缀 ${prefixes ?? "（未设置）"}`)
  }
  if (override["wake.ignorePrefixes"]?.length) {
    parts.push(`忽略前缀 ${override["wake.ignorePrefixes"].join(" / ")}`)
  }
  parts.push(override["proactive.enabled"] === true ? "主动说话" : "不主动说话")
  if (override["proactive.startProbability"] !== undefined) {
    parts.push(`主动概率 ${override["proactive.startProbability"]}`)
  }
  if (override["diary.enabled"] === true) parts.push("日记")
  if (override.agent) parts.push(`agent ${override.agent}`)
  if (override.profile) parts.push(`配置档 ${override.profile}`)
  if (override.model) parts.push(`模型 ${override.model.providerID}/${override.model.id}`)
  if (override.soulPath) parts.push(`角色设定 ${override.soulPath}`)
  else if (override.soulName) parts.push(`角色设定 ${override.soulName}`)
  if (target) {
    parts.push(`收集 ${describeCollectMs(collectWindowMs(override, target, policy))}`)
  } else if (override["collect.privateMs"] !== undefined) {
    parts.push(`私聊收集 ${describeCollectMs(override["collect.privateMs"])}`)
  } else if (override["collect.groupMs"] !== undefined) {
    parts.push(`群聊收集 ${describeCollectMs(override["collect.groupMs"])}`)
  }
  return parts.join("，")
}
