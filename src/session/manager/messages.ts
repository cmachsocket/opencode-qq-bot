/**
 * 消息去重与活跃度：记住收发过的消息号，判断回复资格。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { type ChatTarget, targetKey, targetLabel } from "../../chat"
import { MAX_TRACKED_MESSAGES } from "../storage-schema"
import { chatState } from "./state"
import { scheduleSave } from "./storage"
import { notifyRecovered } from "./turns"
import type { ManagerHost } from "./host"

/** 标记模型已经调用过发送工具；处理恢复正常，重置失败提示。 */
export function markMessageSent(host: ManagerHost, sessionID: string): void {
  const state = host.sessions.get(sessionID)
  if (!state) return
  state.awaitingSend = false
  state.reminders = 0
  notifyRecovered(host, state)
  scheduleSave(host)
}

/**
 * 模型申请本轮的发送权限。
 *
 * 默认不给发送权限：模型得先说明为什么回复，拿到权限后才能调用发送工具。
 * 权限只在本轮有效，轮次结束就失效。
 *
 * @returns 是否批准。会话没有绑定或已经有权限时不算失败。
 */
export function requestReply(
  host: ManagerHost,
  sessionID: string,
  reason: string,
): { granted: boolean; reason: string } {
  const state = host.sessions.get(sessionID)
  if (!state) return { granted: false, reason }
  // 权限只在本轮有效：没有进行中的轮次就不给。
  if (!state.current) {
    host.logger.warn(`${targetLabel(state.target)} 没有进行中的轮次，不给发送权限`)
    return { granted: false, reason }
  }
  state.replyAllowed = true
  state.replyReason = reason
  host.logger.info(`${targetLabel(state.target)} 模型申请本轮发送权限：${reason}`)
  return { granted: true, reason }
}

/** 本轮是否已经拿到发送权限。 */
export function canReply(host: ManagerHost, sessionID: string): boolean {
  return host.sessions.get(sessionID)?.replyAllowed === true
}

/** 记录一条机器人发出的消息，撤回工具只能操作这些消息。 */
export function rememberOutgoing(host: ManagerHost, target: ChatTarget, messageId: string): void {
  track(host, host.outgoing, target, messageId)
}

/** 判断消息是否是机器人发出的。 */
export function isOutgoing(host: ManagerHost, target: ChatTarget, messageId: string): boolean {
  return host.outgoing.get(targetKey(target))?.has(messageId) ?? false
}

/**
 * 记录一条收到的消息，语音转写工具只能操作这些消息。
 *
 * 返回该 ID 是否首次出现，用于忽略 NapCat 重连后重放的同一条消息。
 */
export function rememberIncoming(
  host: ManagerHost,
  target: ChatTarget,
  messageId: string,
): boolean {
  return track(host, host.incoming, target, messageId)
}

/**
 * 把消息 ID 记进目标的集合，超出上限时丢弃最旧的一条。
 *
 * @returns 该 ID 是否是首次记录。
 */
export function track(
  host: ManagerHost,
  map: Map<string, Set<string>>,
  target: ChatTarget,
  messageId: string,
): boolean {
  const key = targetKey(target)
  const ids = map.get(key) ?? new Set<string>()
  const isNew = !ids.has(messageId)
  ids.add(messageId)
  while (ids.size > MAX_TRACKED_MESSAGES) {
    const oldest = ids.values().next().value
    if (oldest === undefined) break
    ids.delete(oldest)
  }
  map.set(key, ids)
  return isNew
}

/** 判断消息是否属于当前目标最近收到的消息。 */
export function isKnownMessage(host: ManagerHost, target: ChatTarget, messageId: string): boolean {
  return (
    isOutgoing(host, target, messageId) ||
    (host.incoming.get(targetKey(target))?.has(messageId) ?? false)
  )
}

/** 记录一次真实用户消息的时间。 */
export function touch(host: ManagerHost, target: ChatTarget): void {
  const state = chatState(host, target)
  state.lastUserMessageAt = Date.now()
  host.activity[targetKey(target)] = state.lastUserMessageAt
  scheduleSave(host)
}

/** 距上次用户消息的沉默时长（秒）。 */
export function silenceSeconds(host: ManagerHost, target: ChatTarget): number {
  return (Date.now() - chatState(host, target).lastUserMessageAt) / 1000
}
