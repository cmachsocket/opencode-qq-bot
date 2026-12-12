/**
 * 聊天级生命周期：重置、停止、压缩、快照与主动说话。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { type ChatTarget, targetKey, targetLabel } from "../../chat"
import { INTERRUPTED_NOTICE } from "../storage-schema"
import { chatState, nextTurnVersion, targetMutex } from "./state"
import { scheduleSave } from "./storage"
import { endTurn, notifyFailure, sessionRunning, upstreamBusy } from "./turns"
import { ensureSession } from "./bindings"
import { detachSession, resetTurnState, syncWatchdog } from "./delivery"
import { clearCollectTimer, clearCollectWindow } from "./buffer"
import type { ManagerHost } from "./host"

/**
 * 重置一个聊天：先打断正在执行的回合，再解绑并删除会话。
 *
 * 下一条消息会新建会话并正常补历史；返回是否真的打断过。
 */
export async function resetTarget(
  host: ManagerHost,
  target: ChatTarget,
): Promise<{ sessionID?: string; interrupted: boolean }> {
  const state = chatState(host, target)
  const { sessionID, interrupted } = await detachSession(host, state)
  state.buffer = []
  state.pending = undefined
  state.pendingAttempts = 0
  state.idleAt = Date.now()
  clearCollectWindow(host, state)
  resetTurnState(host, state, "resetTarget")
  return { sessionID, interrupted }
}

/**
 * 停止一个聊天的当前回合：打断上游执行，并丢掉排队中的消息。
 *
 * 会话与历史都保留，下一条消息接着原会话继续。
 */
export async function stopTarget(
  host: ManagerHost,
  target: ChatTarget,
): Promise<{ interrupted: boolean; dropped: number; droppedPending: boolean }> {
  const state = host.states.get(targetKey(target))
  if (!state) return { interrupted: false, dropped: 0, droppedPending: false }
  return targetMutex(host, target).runExclusive(async () => {
    const dropped = state.buffer.length
    const droppedPending = state.pending !== undefined
    // 模型还没往群里发过东西：停下之后要补一句交代。
    const noReply = state.awaitingSend && !state.current?.proactive
    state.buffer = []
    state.pending = undefined
    state.pendingAttempts = 0
    clearCollectWindow(host, state)
    let interrupted = false
    const sessionID = state.sessionID
    // 上游还在跑时打断它；打断后它可能还会调发送工具，先记下来。
    const running = sessionID ? await sessionRunning(host, sessionID) : false
    if (sessionID && running) {
      try {
        const result = await host.ctx.session.interrupt({ sessionID })
        // 只有上游明确说打断了才算打断：没给结论按没打断处理（与 `/reset` 同一口径）。
        interrupted = result?.interrupted === true
      } catch (error) {
        host.logger.warn(`${targetLabel(target)} 打断会话 ${sessionID} 失败`, error)
      }
    }
    // 轮次就地结束：上游的中断事件可能迟到，不能让这个聊天一直显示执行中。
    const hadTurn = state.current !== undefined
    endTurn(host, state, "stopTarget")
    state.reminders = 0
    state.idleAt = Date.now()
    // 用户喊停了：上游那一轮可能还在跑，它再调发送工具时一律拒绝。
    // 没有正在跑的轮次就不标记：否则人工在 TUI 里驱动会话时也会被拦。
    if (running || hadTurn) {
      state.stopped = true
      // 记下是用户喊停：同一个中断事件不算意外，不能自动续跑。
      state.stopRequestedAt = Date.now()
    }
    scheduleSave(host)
    // 队列清空了，兜底轮询不用再跑。
    syncWatchdog(host)
    if (interrupted && noReply) {
      await notifyFailure(host, state, INTERRUPTED_NOTICE)
    }
    return { interrupted, dropped, droppedPending }
  })
}

/**
 * 让上游压缩一个聊天的会话上下文。
 *
 * 压缩要额外跑一次模型，只有空闲且已绑定会话的聊天才做得了。
 */
export async function compactTarget(
  host: ManagerHost,
  target: ChatTarget,
): Promise<{ compacted: boolean; reason?: "no-session" | "busy" | "failed" }> {
  const state = host.states.get(targetKey(target))
  if (!state) return { compacted: false, reason: "no-session" }
  return targetMutex(host, target).runExclusive(async () => {
    const sessionID = state.sessionID
    if (!sessionID) return { compacted: false, reason: "no-session" }
    // 只认上游：本地轮次状态可能与上游对不上（重启、接管、事件丢失）。
    if (await upstreamBusy(host, state)) {
      return { compacted: false, reason: "busy" }
    }
    try {
      await host.ctx.session.compact({ sessionID })
    } catch (error) {
      host.logger.warn(`${targetLabel(target)} 压缩会话 ${sessionID} 失败`, error)
      return { compacted: false, reason: "failed" }
    }
    return { compacted: true }
  })
}

/** 各聊天当前状态的快照，供管理命令展示。 */
export function snapshot(host: ManagerHost): Array<{
  target: ChatTarget
  sessionID?: string
  busy: boolean
  buffered: number
  pending: boolean
  /** 消息收集窗口的截止时间（毫秒）；有值说明还在攒消息。 */
  collectUntil?: number
}> {
  return [...host.states.values()]
    .map((state) => ({
      target: state.target,
      ...(state.sessionID ? { sessionID: state.sessionID } : {}),
      busy: state.current !== undefined,
      buffered: state.buffer.length,
      pending: state.pending !== undefined,
      ...(state.collectUntil !== undefined ? { collectUntil: state.collectUntil } : {}),
    }))
    .sort((left, right) => targetKey(left.target).localeCompare(targetKey(right.target)))
}

/** 释放定时器等资源。 */
export function dispose(host: ManagerHost): void {
  host.disposed = true
  if (host.watchdog) {
    clearTimeout(host.watchdog)
    host.watchdog = undefined
  }
  for (const state of host.states.values()) clearCollectTimer(host, state)
}

/** 主动说话：向目标对应的会话投递一条合成消息。 */
export async function proactive(
  host: ManagerHost,
  target: ChatTarget,
  text: string,
): Promise<void> {
  const state = chatState(host, target)
  await targetMutex(host, target).runExclusive(async () => {
    if (state.buffer.length > 0 || state.current) return
    const traceId = host.tracer?.startTrace()
    // 先占位，避免用户消息或下一次心跳同时投递。
    state.idleAt = 0
    state.lastDispatchAt = Date.now()
    state.turnStartedAt = nextTurnVersion(host, state.target)
    state.current = {
      text,
      files: [],
      atMe: true,
      proactive: true,
      // 主动说话没有人参与，上下文完全来自聊天内容，权限按最低算。
      role: "proactive",
      ...(traceId ? { traceId } : {}),
    }
    state.role = "proactive"
    state.awaitingSend = true
    state.reminders = 0
    try {
      if (state.sessionID && (await sessionRunning(host, state.sessionID))) {
        endTurn(host, state, "proactive: 上游仍在执行")
        return
      }
      const sessionID = await ensureSession(host, target)
      if (!sessionID) {
        endTurn(host, state, "proactive: 没有会话")
        return
      }
      scheduleSave(host)
      state.lastUserMessageAt = Date.now()
      host.activity[targetKey(target)] = state.lastUserMessageAt
      scheduleSave(host)
      if (traceId) {
        await host.tracer?.record(
          "agent_start",
          traceId,
          { session_id: sessionID, proactive: true },
          targetKey(target),
        )
      }
      await host.ctx.session.synthetic({ sessionID, text })
    } catch (error) {
      state.awaitingSend = false
      endTurn(host, state, "proactive: 投递失败")
      host.logger.error(`${targetLabel(target)} 主动说话失败`, error)
    }
  })
}
