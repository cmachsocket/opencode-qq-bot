/**
 * 轮次本身：版本递增、轮次结束、轮次快照与上游忙碌判定。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { targetKey, targetLabel } from "../../chat"
import { SUBMIT_GRACE_MS, MAX_TURN_CLEARED, toMillis, type ChatState } from "../storage-schema"
import { upstreamRunning } from "../handover"
import { nextTurnVersion } from "./state"
import { scheduleSave } from "./storage"
import type { ManagerHost } from "./host"

/**
 * 结束当前轮次，并记下是哪条路径清的。
 *
 * 所有清空 `current` 的地方都走这里，线上排查时能看出轮次是何时、被谁清掉的。
 */
export function endTurn(host: ManagerHost, state: ChatState, reason: string): void {
  // 轮次结束：这一条续跑链到此为止，下一条消息重新给续跑预算。
  state.resumeAttempts = 0
  state.resumeNeeded = undefined
  if (!state.current) {
    // 不清空也要保留上一次真正的原因，别让空跑覆盖掉关键证据。
    host.logger.debug(`${targetLabel(state.target)} 清轮次时已经没有轮次：${reason}`)
    // 轮次没了就不该再等着模型发消息：否则会留下「没有轮次却还在等回复」的非法组合。
    state.awaitingSend = false
    return
  }
  const now = Date.now()
  state.lastClear = {
    reason,
    at: now,
    role: state.current.role ?? "member",
    ...(state.current.traceId ? { traceId: state.current.traceId } : {}),
  }
  host.logger.debug(`${targetLabel(state.target)} 清空当前轮次：${reason}`, {
    role: state.lastClear.role,
    ...(state.lastClear.traceId ? { trace_id: state.lastClear.traceId } : {}),
  })
  state.current = undefined
  // 轮次结束了：墓碑记下这一轮的版本，写回时把存储里不比它新的在途记录删掉。
  // 墓碑与在途记录用同一个版本，写回时墓碑才盖得住自己写的那条。
  host.turnClearedAt.set(
    targetKey(state.target),
    state.turnStartedAt ?? state.lastDispatchAt ?? nextTurnVersion(host, state.target),
  )
  // 墓碑只用来盖掉存储里的旧记录，留最近这些就够：留着不清理会一直涨。
  while (host.turnClearedAt.size > MAX_TURN_CLEARED) {
    const oldest = host.turnClearedAt.keys().next()
    if (oldest.done) break
    host.turnClearedAt.delete(oldest.value)
  }
  state.turnStartedAt = undefined
  // 轮次结束了就不该再等模型发消息：等回复的标记只在本轮有效。
  state.awaitingSend = false
  // 发送权限只在本轮有效：轮次结束就收回，下一轮要重新说明理由。
  state.replyAllowed = false
  state.replyReason = undefined
  // 在途轮次落盘，重启后不会把已经结束的一轮又恢复出来。
  scheduleSave(host)
}

/** 当前是否有 QQ 消息轮次正在执行；仅用于查询与诊断，不再作为工具门禁。 */
export function hasActiveTurn(host: ManagerHost, sessionID: string): boolean {
  const active = host.sessions.get(sessionID)?.current !== undefined
  if (!active) {
    host.logger.debug(`会话 ${sessionID} 没有在执行的 QQ 轮次`, describeTurn(host, sessionID))
  }
  return active
}

/** 当前轮次的状态快照，供拒绝工具调用时定位原因。 */
export function describeTurn(host: ManagerHost, sessionID: string): Record<string, unknown> {
  const state = host.sessions.get(sessionID)
  if (!state) return { bound: false, now: Date.now() }
  return {
    bound: true,
    target: targetLabel(state.target),
    current: state.current
      ? {
          role: state.current.role ?? "member",
          proactive: state.current.proactive === true,
          ...(state.current.traceId ? { traceId: state.current.traceId } : {}),
        }
      : undefined,
    awaitingSend: state.awaitingSend,
    reminders: state.reminders,
    buffer: state.buffer.length,
    pending: state.pending !== undefined,
    lastDispatchAt: state.lastDispatchAt,
    idleAt: state.idleAt,
    lastClear: state.lastClear,
    replyAllowed: state.replyAllowed,
    replyReason: state.replyReason,
    now: Date.now(),
  }
}

/** 上游会话是否仍在执行。 */
export async function sessionRunning(host: ManagerHost, sessionID: string): Promise<boolean> {
  try {
    const info = await host.ctx.session.get({ sessionID })
    return upstreamRunning((info as { time?: unknown }).time)
  } catch (error) {
    host.logger.debug(`查询会话 ${sessionID} 状态失败`, error)
    return false
  }
}

/**
 * 上游是不是还在跑这个会话。
 *
 * 只认上游：本地轮次状态可能与上游对不上（重启、接管、事件丢失）。
 * 刚投递的轮次可能还没在上游留下忙碌时间，先给它一点时间。
 */
export async function upstreamBusy(host: ManagerHost, state: ChatState): Promise<boolean> {
  if (!state.sessionID) return false
  if (await sessionRunning(host, state.sessionID)) return true
  const idleConfirmed = state.idleAt > 0 && state.idleAt >= state.lastDispatchAt
  if (!idleConfirmed && Date.now() - state.lastDispatchAt < SUBMIT_GRACE_MS) return true
  return false
}

/**
 * 结束信号是否属于更早的轮次。
 *
 * 上游 `time.idle` 只在执行结束时更新；它早于本次投递时间，说明这是上一轮
 * 迟到的 idle/结束事件，不能用来清理当前轮次的状态。
 */
export async function idleIsStale(host: ManagerHost, state: ChatState): Promise<boolean> {
  if (!state.sessionID || state.lastDispatchAt === 0) return false
  try {
    const info = await host.ctx.session.get({ sessionID: state.sessionID })
    const time = (info as { time?: { idle?: unknown } }).time
    const idleAt = toMillis(time?.idle)
    const stale = idleAt !== undefined && idleAt < state.lastDispatchAt
    host.logger.debug(`${targetLabel(state.target)} 结束信号时间比对`, {
      idleAt,
      lastDispatchAt: state.lastDispatchAt,
      stale,
    })
    return stale
  } catch (error) {
    host.logger.debug(`${targetLabel(state.target)} 查询会话结束时间失败`, error)
    return false
  }
}

/**
 * 往聊天里补一条失败或中断的固定提示。
 *
 * 同一目标连续失败只提示一次，不按时间重复刷屏；恢复处理（模型成功发出消息或空闲结束）
 * 后由 `notifyRecovered` 重置，下一次失败才会再提示。发送失败也只写日志，不影响缓存投递。
 * `force` 用于必须让用户看到的结果（例如自动续跑用尽），仍会提示并记录已提示。
 */
export async function notifyFailure(
  host: ManagerHost,
  state: ChatState,
  text: string,
  force = false,
): Promise<void> {
  if (!host.notify) return
  const key = targetKey(state.target)
  if (!force && host.noticeAt.has(key)) return
  host.noticeAt.set(key, Date.now())
  try {
    await host.notify(state.target, text)
    host.logger.debug(`${targetLabel(state.target)} 已补发失败提示`)
  } catch (error) {
    host.logger.warn(`${targetLabel(state.target)} 补发失败提示失败`, error)
  }
}

/** 处理恢复正常：清掉该目标的失败提示记录，下一次失败可以重新提示一次。 */
export function notifyRecovered(host: ManagerHost, state: ChatState): void {
  host.noticeAt.delete(targetKey(state.target))
}
