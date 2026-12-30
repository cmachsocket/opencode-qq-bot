/**
 * 消息缓冲与收集窗口：会话忙碌时先攒着，空闲后再合并成一轮。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { SessionMessage } from "@opencode/schema"
import { unrefTimer } from "../../async"
import { type ChatTarget, targetLabel } from "../../chat"
import { collectWindowMs } from "../../overrides"
import {
  MAX_BUFFER_TURNS,
  MAX_BUFFER_BYTES,
  type Turn,
  type ChatState,
  turnBytes,
} from "../storage-schema"
import { chatState, targetMutex } from "./state"
import { describeTurn, endTurn, idleIsStale, notifyRecovered } from "./turns"
import { drain } from "./delivery"
import type { ManagerHost } from "./host"

/** 收到一条消息：先入队，再尝试投递；上游忙时留在队列里。 */
export async function enqueue(host: ManagerHost, target: ChatTarget, turn: Turn): Promise<void> {
  const state = chatState(host, target)
  const queued = turn.id ? turn : { ...turn, id: SessionMessage.ID.create() }
  await targetMutex(host, target).runExclusive(async () => {
    pushBuffered(host, state, queued)
    await openCollectWindow(host, state)
    await drain(host, state)
  })
}

/**
 * 打开消息收集窗口：窗口期间的消息先攒着，到点再合并成一轮发出去。
 *
 * 窗口从第一条消息开始计时，后续消息不重置；聊天自己的覆盖优先于全局配置。
 * 窗口为 0 表示不收集，收到消息就按原来的节奏走。
 */
export async function openCollectWindow(host: ManagerHost, state: ChatState): Promise<void> {
  if (state.collectUntil !== undefined) return
  const override = await host.overrides?.for(state.target)
  const window = collectWindowMs(override ?? {}, state.target, host.config.collect)
  if (window <= 0) return
  startCollectWindow(host, state, Date.now() + window)
  host.logger.info(`${targetLabel(state.target)} 消息收集窗口 ${window}ms 已开启`)
}

/** 开启收集窗口：到点后关闭窗口，把攒下的消息一起投出去。 */
export function startCollectWindow(host: ManagerHost, state: ChatState, deadline: number): void {
  state.collectUntil = deadline
  const timer = setTimeout(
    () => {
      state.collectTimer = undefined
      void closeCollectWindow(host, state, deadline)
    },
    Math.max(0, deadline - Date.now()),
  )
  unrefTimer(timer)
  state.collectTimer = timer
}

/** 收集窗口到点：关掉窗口，把攒下的消息一起投出去。 */
export async function closeCollectWindow(
  host: ManagerHost,
  state: ChatState,
  deadline: number,
): Promise<void> {
  try {
    await targetMutex(host, state.target).runExclusive(async () => {
      // 窗口已经被换过（重置、停止或又开了一个）：这一批交给新窗口处理。
      if (state.collectUntil !== deadline) return
      clearCollectTimer(host, state)
      state.collectUntil = undefined
      await drain(host, state)
    })
  } catch (error) {
    host.logger.warn(`${targetLabel(state.target)} 收集窗口到期后投递失败`, error)
  }
}

/** 关掉收集窗口的定时器；已经开了的窗口不受影响。 */
export function clearCollectTimer(host: ManagerHost, state: ChatState): void {
  if (!state.collectTimer) return
  clearTimeout(state.collectTimer)
  state.collectTimer = undefined
}

/** 丢掉收集窗口：攒着的消息不再等窗口，直接按正常节奏走。 */
export function clearCollectWindow(host: ManagerHost, state: ChatState): void {
  clearCollectTimer(host, state)
  state.collectUntil = undefined
}

export function pushBuffered(host: ManagerHost, state: ChatState, turn: Turn): void {
  state.buffer.push(turn)
  let bytes = state.buffer.reduce((total, item) => total + turnBytes(item), 0)
  while (
    state.buffer.length > 1 &&
    (state.buffer.length > MAX_BUFFER_TURNS || bytes > MAX_BUFFER_BYTES)
  ) {
    const dropped = state.buffer.shift()
    if (!dropped) break
    bytes -= turnBytes(dropped)
    host.logger.warn(`${targetLabel(state.target)} 缓存已满，丢弃最早的一条消息`)
  }
  if (state.buffer.length === 1 && bytes > MAX_BUFFER_BYTES) {
    host.logger.warn(`${targetLabel(state.target)} 单条消息超过缓存上限，仍保留该消息`)
  }
  host.logger.info(`${targetLabel(state.target)} 消息已入队（累计 ${state.buffer.length} 条）`)
}

/** 会话状态变为 idle 后，把缓存的消息合并成新的一轮投递。 */
export async function flushBuffered(host: ManagerHost, sessionID: string): Promise<void> {
  const state = host.sessions.get(sessionID)
  if (!state) return
  await targetMutex(host, state.target).runExclusive(async () => {
    host.logger.debug(
      `${targetLabel(state.target)} 收到空闲状态事件`,
      describeTurn(host, sessionID),
    )
    if (await idleIsStale(host, state)) {
      host.logger.debug(`${targetLabel(state.target)} 忽略上一轮迟到的结束信号`)
      return
    }
    // 上游已经空闲：被 `/stop` 拦下的那一轮也结束了，限制可以撤掉。
    state.stopped = false
    if (state.buffer.length === 0 && !state.pending) {
      // 只有没有新轮次时，idle 时间才代表当前状态；投递缓存时若也写入，
      // 会与紧接着的 dispatch 落在同一毫秒，误判为新一轮已经结束。
      state.idleAt = Date.now()
      endTurn(host, state, "flushBuffered: 空闲且无缓存")
      // 上游正常空闲且没有待办：处理已经恢复，下一次失败可以重新提示。
      notifyRecovered(host, state)
      return
    }
    host.logger.debug(`${targetLabel(state.target)} 空闲，投递 ${state.buffer.length} 条缓存消息`)
    await drain(host, state, true)
  })
}
